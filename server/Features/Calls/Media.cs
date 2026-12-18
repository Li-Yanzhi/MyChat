using System.Diagnostics;
using System.Net.WebSockets;

namespace MyChat;

internal sealed partial class ChatApp
{
    private sealed class MediaPeer(HttpContext context, string uid, string session, bool meeting) : IDisposable
    {
        public readonly string Uid = uid;
        public readonly string Session = session;
        public readonly bool Meeting = meeting;
        public byte Id;
        public string Key = "";
        public readonly Queue<byte[]> Media = new();
        public readonly Queue<byte[]> Controls = new();
        public readonly SemaphoreSlim Pending = new(0);
        public readonly CancellationTokenSource Lifetime = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted, context.RequestServices.GetRequiredService<IHostApplicationLifetime>().ApplicationStopping);
        public bool Closing;
        private readonly byte[] _buffer = new byte[((meeting ? 64 : 96) << 10) + 1];

        // Called under Gate. A congested socket drops media but never loses roster changes.
        public void SendMedia(ReadOnlyMemory<byte> data)
        {
            if (Closing || Media.Count >= (Meeting ? 32 : 10)) return;
            Media.Enqueue(data.ToArray());
            Pending.Release();
        }

        public void SendRoster(byte[] roster)
        {
            if (Closing) return;
            if (Controls.Count >= 10) Close();
            else
            {
                Controls.Enqueue(roster);
                Pending.Release();
            }
        }

        public void Close()
        {
            if (Closing) return;
            Closing = true;
            Pending.Release();
        }

        public async ValueTask<(WebSocketMessageType Type, Memory<byte> Data)> ReceiveAsync(
            WebSocket socket, CancellationToken token)
        {
            var size = 0;
            while (true)
            {
                var part = await socket.ReceiveAsync(_buffer.AsMemory(size), token);
                size += part.Count;
                if (part.MessageType == WebSocketMessageType.Close || size >= _buffer.Length)
                    return (WebSocketMessageType.Close, default);
                if (part.EndOfMessage) return (part.MessageType, _buffer.AsMemory(0, size));
            }
        }

        public void Dispose()
        {
            Lifetime.Dispose();
            Pending.Dispose();
        }
    }

    private static async Task<WebSocket> AcceptMediaAsync(HttpContext context, MediaPeer peer)
    {
        using var handshake = CancellationTokenSource.CreateLinkedTokenSource(peer.Lifetime.Token);
        handshake.CancelAfter(TimeSpan.FromSeconds(5));
        using var abort = handshake.Token.Register(context.Abort);
        var options = new WebSocketAcceptContext();
        if (peer.Meeting)
        {
            options.KeepAliveInterval = TimeSpan.FromSeconds(5);
            options.KeepAliveTimeout = TimeSpan.FromSeconds(20);
        }
        return await context.WebSockets.AcceptWebSocketAsync(options);
    }

    private async Task ReadMediaAsync(WebSocket socket, MediaPeer peer,
        Func<WebSocketMessageType, Memory<byte>, bool> forward)
    {
        using var read = CancellationTokenSource.CreateLinkedTokenSource(peer.Lifetime.Token);
        var start = Stopwatch.GetTimestamp();
        int bytes = 0, frames = 0;
        while (!read.IsCancellationRequested)
        {
            if (!peer.Meeting) read.CancelAfter(TimeSpan.FromSeconds(18));
            var (type, data) = await peer.ReceiveAsync(socket, read.Token);
            if (type == WebSocketMessageType.Close) return;
            if (Stopwatch.GetElapsedTime(start) >= TimeSpan.FromSeconds(1))
            {
                start = Stopwatch.GetTimestamp();
                bytes = frames = 0;
            }
            bytes += data.Length;
            frames++;
            if (peer.Meeting ? bytes > (5 << 20) : bytes > (768 << 10) || frames > 180) return;
            lock (Gate)
                if (peer.Closing || !forward(type, data)) return;
        }
    }

    private async Task WriteMediaAsync(WebSocket socket, MediaPeer peer, Func<bool> valid)
    {
        var interval = TimeSpan.FromSeconds(peer.Meeting ? 5 : 1);
        var lastCheck = Stopwatch.GetTimestamp();
        using var write = CancellationTokenSource.CreateLinkedTokenSource(peer.Lifetime.Token);
        while (!write.IsCancellationRequested)
        {
            var remaining = interval - Stopwatch.GetElapsedTime(lastCheck);
            if (remaining.TotalMilliseconds < 1)
            {
                lock (Gate)
                    if (!valid()) return;
                lastCheck = Stopwatch.GetTimestamp();
                continue;
            }
            if (!await peer.Pending.WaitAsync(remaining, write.Token)) continue;
            byte[] packet;
            WebSocketMessageType type;
            lock (Gate)
            {
                if (peer.Closing) return;
                var control = peer.Controls.Count > 0;
                type = control ? WebSocketMessageType.Text : WebSocketMessageType.Binary;
                packet = (control ? peer.Controls : peer.Media).Dequeue();
            }
            write.CancelAfter(TimeSpan.FromSeconds(peer.Meeting ? 7 : 3));
            await socket.SendAsync(packet.AsMemory(), type, true, write.Token);
            write.CancelAfter(Timeout.Infinite);
        }
    }

    private async Task StreamMediaAsync(WebSocket socket, MediaPeer peer, Func<bool> valid,
        Func<WebSocketMessageType, Memory<byte>, bool> forward)
    {
        var writer = WriteMediaAsync(socket, peer, valid);
        var reader = ReadMediaAsync(socket, peer, forward);
        var finished = await Task.WhenAny(reader, writer);
        // Cancelling a pending ReceiveAsync aborts the socket, so send a server-initiated close first.
        if (finished == writer) await CloseMediaAsync(socket);
        await peer.Lifetime.CancelAsync();
        try
        {
            await Task.WhenAll(reader, writer);
        }
        catch (Exception ex) when (ex is OperationCanceledException or WebSocketException or IOException) { }
        if (finished == reader) await CloseMediaAsync(socket);
    }

    private static async Task CloseMediaAsync(WebSocket socket)
    {
        if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            try { await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", timeout.Token); }
            catch (Exception ex) when (ex is OperationCanceledException or WebSocketException or IOException) { }
        }
    }

    internal async Task RelayAsync(HttpContext context, string uid, string session)
    {
        if (!context.WebSockets.IsWebSocketRequest || string.IsNullOrEmpty(context.Request.Headers.Origin))
            throw new ApiError(403, "仅支持站内通话");
        var id = context.Request.Query["call"].FirstOrDefault() ?? "";
        using var peer = new MediaPeer(context, uid, session, meeting: false);
        MediaPeer?[] room;
        int side;
        lock (Gate)
        {
            if (!_calls.TryGetValue(id, out var pair) || !pair.Accepted || pair.Relay == null ||
                !Db.Friends(pair.Caller, pair.Callee) || !ValidSession(uid, session))
                throw new ApiError(403, "通话不可用");
            side = uid == pair.Callee ? 1 : 0;
            room = pair.Relay;
            if (pair.Sessions[side] != session || room[side] != null)
                throw new ApiError(403, "通话不可用");
            room[side] = peer;
        }

        bool Valid() => _calls.GetValueOrDefault(id)?.Relay == room && ValidSession(uid, session);
        bool Forward(WebSocketMessageType type, Memory<byte> data)
        {
            if (type != WebSocketMessageType.Binary || data.Length < 29 || !Valid()) return false;
            var target = room[1 - side];
            if (target != null && ValidSession(target.Uid, target.Session)) target.SendMedia(data);
            return true;
        }

        try
        {
            using var socket = await AcceptMediaAsync(context, peer);
            await StreamMediaAsync(socket, peer, Valid, Forward);
        }
        finally
        {
            lock (Gate) room[side] = null;
        }
    }
}
