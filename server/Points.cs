using System.Security.Cryptography;
using System.Text.Json.Serialization;

namespace MyChat;

internal sealed class PointClaim
{
    public string User { get; set; } = "";
    public int Amount { get; set; }
    public long At { get; set; }
}

internal sealed class PointOrder
{
    public string Id { get; set; } = "";
    public string Chat { get; set; } = "";
    public string From { get; set; } = "";
    public string Kind { get; set; } = "";
    public string Note { get; set; } = "";
    public int Total { get; set; }
    public int Count { get; set; }
    public long At { get; set; }
    public long Expires { get; set; }
    public List<string> Eligible { get; set => field = value ?? []; } = [];
    public List<PointClaim> Claims { get; set => field = value ?? []; } = [];
    public string Closed { get; set; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public long ClosedAt { get; set; }

    internal bool Packet => Kind is "red" or "lucky";

    internal string Status(long now)
    {
        if (Closed != "") return Closed;
        if (Claims.Count == Count) return "completed";
        return now >= Expires ? "expired" : "pending";
    }

    internal (int Remaining, int Mine) Amounts(string uid)
    {
        var remaining = Total;
        var mine = 0;
        foreach (var claim in Claims)
        {
            remaining -= claim.Amount;
            if (claim.User == uid)
                mine = claim.Amount;
        }
        return (remaining, mine);
    }
}

internal sealed partial class ChatApp
{
    private const int WelcomePoints = 1000;
    private const long PointLifetimeMs = 24L * 60 * 60 * 1000;

    // Keep eligibility private, and hide unopened packet totals and claims.
    private sealed class OrderView(PointOrder order, string status, int mine, int refund, bool hidden)
    {
        public string Id { get; } = order.Id;
        public string Chat { get; } = order.Chat;
        public string From { get; } = order.From;
        public string Kind { get; } = order.Kind;
        public string Note { get; } = order.Note;
        public int Total { get; } = hidden ? 0 : order.Total;
        public int Count { get; } = order.Count;
        public long At { get; } = order.At;
        public long Expires { get; } = order.Expires;
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public List<PointClaim>? Claims { get; } = hidden || order.Claims.Count == 0 ? null : order.Claims;
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? Closed { get; } = order.Closed == "" ? null : order.Closed;
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
        public long ClosedAt { get; } = order.ClosedAt;
        public string Status { get; } = status;
        public int Taken { get; } = order.Claims.Count;
        public int Mine { get; } = mine;
        public int Refund { get; } = refund;
    }

    internal object Wallet(string uid, long now, out long next)
    {
        var orders = new Dictionary<string, OrderView>();
        var balance = PointBalance(uid, now, orders, out next);
        return new { balance, welcome = WelcomePoints, orders };
    }

    // Derive balances from the ledger so expired reservations also release across restarts.
    private int PointBalance(string uid, long now, Dictionary<string, OrderView>? views, out long next)
    {
        var balance = WelcomePoints;
        next = 0;
        foreach (var (id, order) in Db.Orders)
        {
            var sender = order.From == uid;
            if (!sender && !order.Eligible.Contains(uid))
                continue;

            var (remaining, mine) = order.Amounts(uid);
            var status = order.Status(now);
            if (status == "pending" && (next == 0 || order.Expires < next))
                next = order.Expires;
            var refund = 0;
            if (order.Kind == "request")
            {
                if (status == "completed")
                    balance += sender ? order.Total : -order.Total;
            }
            else if (sender)
            {
                if (status is "expired" or "declined")
                    refund = remaining;
                balance += refund - order.Total;
            }
            else
            {
                balance += mine;
            }

            if (views is not null)
                views[id] = new OrderView(order, status, mine, refund, !sender && order.Packet && mine == 0);
        }
        return balance;
    }

    private object PointAction(string uid, string action, Params input, long now)
    {
        if (uid != input.Actor)
            throw new ApiError(400, "登录账号已变化，请刷新后重新确认");
        var chat = Db.FindChat(uid, input.Chat);
        if (chat is null || chat.Members.Count < 2)
            throw new ApiError(400, "请在好友或群聊中使用积分");
        if (action == "settle")
        {
            if (!Db.Orders.TryGetValue(input.Id, out var existing) || existing.Chat != chat.Id)
                throw new ApiError(400, "交易不存在");
            return Settle(uid, existing, input.Kind, now);
        }

        if (!ValidNonce(input.Id))
            throw new ApiError(400, "缺少有效的请求编号");
        var id = "m_" + Digest($"{uid}:{input.Id}");
        var note = input.Text.Trim();
        if (Db.Orders.TryGetValue(id, out var previous))
        {
            if (previous.From == uid && previous.Chat == chat.Id && previous.Kind == input.Kind &&
                previous.Total == input.Amount && previous.Count == input.Count && previous.Note == note)
                return new { id };
            throw new ApiError(400, "请求编号已使用，请重新发起");
        }
        if (!ValidString(note, 60) || note.Contains('\n') || note.Contains('\r'))
            throw new ApiError(400, "请使用 60 字以内的单行留言");
        if (input.Amount is < 1 or > 1_000_000)
            throw new ApiError(400, "请输入 1 至 1,000,000 之间的整数积分");
        if (input.Count < 1 || input.Count >= chat.Members.Count || input.Count > input.Amount)
            throw new ApiError(400, "份数不能超过可领取人数，每份至少 1 积分");

        switch (input.Kind)
        {
            case "transfer" or "request":
                if (chat.Leader != "" || chat.Members.Count != 2 || input.Count != 1)
                    throw new ApiError(400, "转账和收款仅支持好友单聊");
                break;
            case "red":
                if (input.Amount % input.Count != 0)
                    throw new ApiError(400, "普通红包总积分须能被份数整除");
                break;
            case "lucky":
                if (chat.Members.Count < 3)
                    throw new ApiError(400, "拼手气红包仅支持群聊");
                break;
            default:
                throw new ApiError(400, "未知积分操作");
        }
        if (input.Kind != "request" && PointBalance(uid, now, null, out _) < input.Amount)
            throw new ApiError(400, "可用积分不足");

        var eligible = chat.Members.FindAll(member => member != uid);
        if (chat.Leader == "" && chat.Members.Count == 2 && eligible.Any(member => !Db.Friends(uid, member)))
            throw new ApiError(400, "仅可发送给好友");
        Db.Orders[id] = new PointOrder
        {
            Id = id, Chat = chat.Id, Kind = input.Kind, From = uid, Note = note,
            Total = input.Amount, Count = input.Count, At = now, Expires = now + PointLifetimeMs, Eligible = eligible
        };
        chat.Messages.Add(new Message { Id = id, From = uid, At = now, Kind = "points", Text = note });
        return new { id };
    }

    private object Settle(string uid, PointOrder order, string operation, long now)
    {
        var id = order.Id;
        var request = order.Kind == "request";
        if (operation == "cancel" && request && uid == order.From)
        {
            if (order.Status(now) != "pending")
                throw new ApiError(400, "收款已结束");
            order.Closed = "cancelled";
            order.ClosedAt = now;
            return new { id };
        }
        if (!order.Eligible.Contains(uid))
            throw new ApiError(400, "你不能处理这笔交易");
        var (remaining, mine) = order.Amounts(uid);
        if (operation == (request ? "pay" : "collect") && mine > 0)
            return new { id, amount = mine };
        if (order.Status(now) != "pending")
            throw new ApiError(400, "交易已结束，请查看详情");
        if (operation == "decline" && !order.Packet)
        {
            order.Closed = "declined";
            order.ClosedAt = now;
            return new { id };
        }
        if (request)
        {
            if (operation != "pay")
                throw new ApiError(400, "请确认支付积分");
            if (PointBalance(uid, now, null, out _) < order.Total)
                throw new ApiError(400, "可用积分不足");
        }
        else if (operation != "collect")
            throw new ApiError(400, "请选择领取操作");

        var shares = order.Count - order.Claims.Count;
        var amount = remaining / shares;
        if (order.Kind == "lucky" && shares > 1)
        {
            var upper = Math.Min(remaining - shares + 1, remaining * 2 / shares);
            try
            {
                amount = RandomNumberGenerator.GetInt32(1, upper + 1);
            }
            catch (CryptographicException)
            {
                throw new ApiError(400, "拆红包失败，请重试");
            }
        }
        order.Claims.Add(new PointClaim { User = uid, At = now, Amount = amount });
        return new { id, amount };
    }
}
