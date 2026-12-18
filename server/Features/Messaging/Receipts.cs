namespace MyChat;

internal sealed partial class ChatApp
{
    private object SetReadPrivacy(string uid, Params input)
    {
        Db.ReadPrivate[uid] = input.Enabled ?? throw new ApiError(400, "缺少设置");
        return new { };
    }

    internal bool Ack(string uid, Params input)
    {
        var acks = input.Acks ?? [];
        if (input.Actor != uid || acks.Count > 100)
            throw new ApiError(400, "回执账号或数量错误");

        // Validate the entire batch before advancing either watermark.
        var updates = new Dictionary<Chat, Receipt>(ReferenceEqualityComparer.Instance);
        foreach (var ack in acks)
        {
            if (ack is null)
                throw new ApiError(400, "无效的消息进度");
            var chat = Db.FindChat(uid, ack.Chat);
            if (chat is null || ack.Read < 0 || ack.Delivered < ack.Read || ack.Delivered > chat.Messages.Count)
                throw new ApiError(400, "无效的消息进度");
            if (!updates.TryGetValue(chat, out var old))
                old = chat.Receipts?.GetValueOrDefault(uid) ?? new Receipt(0, 0);
            var next = new Receipt(Math.Max(old.Delivered, ack.Delivered), Math.Max(old.Read, ack.Read));
            if (next != old)
                updates[chat] = next;
        }

        foreach (var (chat, receipt) in updates)
            (chat.Receipts ??= [])[uid] = receipt;
        return updates.Count != 0;
    }
}
