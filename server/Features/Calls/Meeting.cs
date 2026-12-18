using System.Net.WebSockets;
using System.Text;
using System.Text.Json;

namespace MyChat;

internal sealed partial class ChatApp
{
    private const int MeetingLimit = 9;
    private readonly Dictionary<string, Dictionary<byte, MediaPeer>> _meetings = [];
    private sealed record MeetingHello(string? Key);
    private sealed record MeetingControl(bool End, byte Remove);

    internal int MeetingCount(string chatId) => _meetings.GetValueOrDefault(chatId)?.Count ?? 0;

    private Chat? MeetingChat(string chatId, MediaPeer peer)
    {
        var chat = Db.FindChat(peer.Uid, chatId);
        return !string.IsNullOrEmpty(chat?.Leader) && ValidSession(peer.Uid, peer.Session) ? chat : null;
    }

    private void BroadcastMeeting(Dictionary<byte, MediaPeer> room)
    {
        var roster = JsonSerializer.SerializeToUtf8Bytes(room.Values.Select(p => new { p.Id, p.Uid, p.Key }), Json);
        foreach (var peer in room.Values) peer.SendRoster(roster);
        Bump();
    }

    private static async Task<bool> ReadMeetingHelloAsync(WebSocket socket, MediaPeer peer)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(peer.Lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        try
        {
            var (type, data) = await peer.ReceiveAsync(socket, timeout.Token);
            if (type == WebSocketMessageType.Close) return false;
            var key = JsonSerializer.Deserialize<MeetingHello>(data.Span, Json)?.Key;
            if (key == null || Encoding.UTF8.GetByteCount(key) is < 32 or > 512) return false;
            peer.Key = key;
            return true;
        }
        catch (Exception ex) when (ex is JsonException or OperationCanceledException or WebSocketException or IOException)
        {
            return false;
        }
    }

    internal async Task MeetingAsync(HttpContext context, string uid, string session)
    {
        var chatId = context.Request.Query["chat"].FirstOrDefault() ?? "";
        using var peer = new MediaPeer(context, uid, session, meeting: true);
        lock (Gate)
            if (string.IsNullOrEmpty(context.Request.Headers.Origin) || MeetingChat(chatId, peer) == null)
                throw new ApiError(403, "仅限群成员");
        if (!context.WebSockets.IsWebSocketRequest) throw new ApiError(400, "请使用 WebSocket 连接");
        using var socket = await AcceptMediaAsync(context, peer);
        if (!await ReadMeetingHelloAsync(socket, peer)) return;

        Dictionary<byte, MediaPeer> room;
        lock (Gate)
        {
            if (MeetingChat(chatId, peer) == null) return;
            room = _meetings.GetValueOrDefault(chatId) ?? [];
            if (room.Count >= MeetingLimit || room.Values.Any(p => p.Uid == uid)) return;
            peer.Id = 1;
            while (room.ContainsKey(peer.Id)) peer.Id++;
            room.Add(peer.Id, peer);
            _meetings[chatId] = room;
            BroadcastMeeting(room);
        }

        bool Forward(WebSocketMessageType type, Memory<byte> data)
        {
            var chat = MeetingChat(chatId, peer);
            if (chat == null) return false;
            if (type == WebSocketMessageType.Binary && data.Length > 29)
            {
                if (room.TryGetValue(data.Span[0], out var target) && target != peer && MeetingChat(chatId, target) != null)
                {
                    data.Span[0] = peer.Id;
                    target.SendMedia(data);
                }
            }
            else if (type == WebSocketMessageType.Text && chat.Leader == uid)
            {
                MeetingControl? command;
                try { command = JsonSerializer.Deserialize<MeetingControl>(data.Span, Json); }
                catch (JsonException) { return true; }
                if (command != null)
                    foreach (var member in room.Values)
                        if (command.End || member.Id == command.Remove) member.Close();
            }
            return true;
        }

        try
        {
            await StreamMediaAsync(socket, peer, () => MeetingChat(chatId, peer) != null, Forward);
        }
        finally
        {
            lock (Gate)
            {
                room.Remove(peer.Id);
                BroadcastMeeting(room);
                if (room.Count == 0) _meetings.Remove(chatId);
            }
        }
    }
}
