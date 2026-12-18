using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace MyChat;

internal sealed partial class ChatApp
{
    private const int MaxSignals = 64;
    private const int MaxSignalBytes = 16 << 20;
    private static readonly TimeSpan SignalLifetime = TimeSpan.FromMinutes(1);
    private static readonly JsonElement EmptySignalData = JsonSerializer.SerializeToElement(new { });

    [GeneratedRegex(@"\A[A-Za-z0-9_-]{1,128}\z")]
    private static partial Regex CallId();

    private sealed record CallEvent(string From, string Call, string Type, JsonElement Data, long Seq,
        [property: JsonIgnore] DateTimeOffset At, [property: JsonIgnore] int Bytes);

    private sealed class CallPair(string caller, string callee, string session, DateTimeOffset invited)
    {
        public readonly string Caller = caller;
        public readonly string Callee = callee;
        public readonly DateTimeOffset Invited = invited;
        public readonly string[] Sessions = [session, ""];
        public bool Accepted;
        public MediaPeer?[]? Relay;

        public bool Matches(string from, string to) =>
            from == Caller && to == Callee || from == Callee && to == Caller;
    }

    // Transient state belongs to the running app, never to a database snapshot.
    private readonly HashSet<string> _callable = [];
    private readonly Dictionary<string, CallPair> _calls = [];
    private readonly Dictionary<string, Queue<CallEvent>> _inboxes = [];
    private int _signalBytes;

    internal void Advertise(string uid, bool capable)
    {
        if (capable ? _callable.Add(uid) : _callable.Remove(uid)) Bump();
    }

    internal bool Callable(string uid) => _callable.Contains(uid);

    internal void ExpireCalls(DateTimeOffset now)
    {
        _callable.RemoveWhere(uid => !LastSeen.ContainsKey(uid));
        foreach (var (id, pair) in _calls)
            if (!LastSeen.ContainsKey(pair.Caller) || !LastSeen.ContainsKey(pair.Callee) ||
                !pair.Accepted && now - pair.Invited >= SignalLifetime)
                _calls.Remove(id);

        foreach (var (id, queue) in _inboxes)
        {
            while (queue.TryPeek(out var item) && now - item.At >= SignalLifetime)
                _signalBytes -= queue.Dequeue().Bytes;
            if (queue.Count == 0) _inboxes.Remove(id);
        }
    }

    internal object SignalsFor(string uid)
    {
        if (!_inboxes.TryGetValue(uid, out var queue)) return Array.Empty<CallEvent>();
        var cutoff = DateTimeOffset.UtcNow - SignalLifetime;
        return queue.SkipWhile(item => item.At <= cutoff).ToArray();
    }

    internal object QueueSignal(string uid, string session, Params input)
    {
        var to = input.To;
        var id = input.Call;
        if (Db.Cloud != null && !Db.Friends(uid, to))
            throw new ApiError(403, "仅限好友或会话成员使用");
        if (to == uid || Db.User(to) == null || string.IsNullOrEmpty(id) || !CallId().IsMatch(id))
            throw new ApiError(400, "通话对象或编号无效");
        var data = input.Data.ValueKind == JsonValueKind.Undefined ? EmptySignalData : input.Data;
        if (data.ValueKind != JsonValueKind.Object)
            throw new ApiError(400, "通话参数必须是 JSON 对象");

        var now = DateTimeOffset.UtcNow;
        ExpireCalls(now);
        var queue = _inboxes.GetValueOrDefault(to) ?? new Queue<CallEvent>();
        var bytes = Encoding.UTF8.GetByteCount(data.GetRawText());
        var total = _signalBytes + bytes - (queue.Count == MaxSignals ? queue.Peek().Bytes : 0);
        if (total > MaxSignalBytes)
            throw new ApiError(400, "通话服务繁忙，请稍后再试");

        if (input.Type == "invite")
        {
            if (_calls.ContainsKey(id)) throw new ApiError(400, "通话编号已使用");
            if (!Callable(uid) || !Callable(to))
                throw new ApiError(400, "当前设备或对方暂时无法接听通话");
            if (_calls.Values.Count(pair => pair.Caller == uid) >= 4)
                throw new ApiError(400, "请先结束已有通话");
            _calls.Add(id, new CallPair(uid, to, session, now));
        }
        else
        {
            if (!_calls.TryGetValue(id, out var pair) || !pair.Matches(uid, to))
                throw new ApiError(400, "通话不存在或已结束");
            var bound = pair.Sessions[uid == pair.Callee ? 1 : 0];
            if (bound != "" && bound != session)
                throw new ApiError(400, "通话已在另一台设备上处理");
            switch (input.Type)
            {
                case "accept":
                    if (uid != pair.Callee) throw new ApiError(400, "只有接听方可接受邀请");
                    if (pair.Accepted) throw new ApiError(400, "通话已接听");
                    pair.Sessions[1] = session;
                    pair.Accepted = true;
                    break;
                case "offer" or "answer" or "ice":
                    break;
                case "relay":
                    if (!pair.Accepted || Db.Cloud == null)
                        throw new ApiError(400, "通话未接听或不支持中继");
                    pair.Relay ??= new MediaPeer?[2];
                    break;
                case "reject" or "busy":
                    if (pair.Accepted) throw new ApiError(400, "通话已接听");
                    goto case "end";
                case "end":
                    _calls.Remove(id);
                    break;
                default:
                    throw new ApiError(400, "不支持的通话操作");
            }
        }

        if (queue.Count == MaxSignals) queue.Dequeue();
        Bump();
        _signalBytes = total;
        queue.Enqueue(new CallEvent(uid, id, input.Type, data.Clone(), Version, now, bytes));
        _inboxes[to] = queue;
        return new { seq = Version };
    }
}
