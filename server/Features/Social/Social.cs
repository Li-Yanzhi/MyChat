using System.Text.RegularExpressions;

namespace MyChat;

internal sealed class GroupInvite
{
    public string Key { get; set; } = "";
    public long Until { get; set; }
}

internal sealed class GroupPoll
{
    public List<string> Options { get; set => field = value ?? []; } = [];
    public Dictionary<string, int> Votes { get; set => field = value ?? []; } = [];
    public bool Closed { get; set; }
}

internal sealed partial class ChatApp
{
    private object FriendAction(string uid, string action, Params input)
    {
        var accounts = Db.Cloud!;
        if (action == "friend")
        {
            var handle = input.Id.Trim().ToLowerInvariant();
            if (!accounts.Logins.TryGetValue(handle, out var login) || login.Uid == "" ||
                login.Uid == uid || Db.Friends(uid, login.Uid))
                throw new ApiError(400, "未找到账号或已经是好友");
            if (!ValidString(input.Text, 120))
                throw new ApiError(400, "验证消息最多 120 字");

            var id = login.Uid;
            Db.Greetings[$"{id}/{uid}"] = input.Text.Trim();
            var pending = accounts.Pending.GetValueOrDefault(id) ?? [];
            if (!pending.Contains(uid))
                pending.Add(uid);
            accounts.Pending[id] = pending;
            return new { };
        }

        var requester = input.Id;
        if (accounts.Pending.GetValueOrDefault(uid)?.Remove(requester) != true)
            throw new ApiError(400, "好友请求不存在");
        Db.Greetings.Remove($"{uid}/{requester}");
        if (input.Enabled != true)
            return new { };

        accounts.Contacts[requester] = [.. (accounts.Contacts.GetValueOrDefault(requester) ?? []), uid];
        accounts.Contacts[uid] = [.. (accounts.Contacts.GetValueOrDefault(uid) ?? []), requester];
        return new { id = Db.MakeChat([uid, requester], "") };
    }

    private object ManageGroup(string uid, Params input)
    {
        var chat = Db.FindChat(uid, input.Chat);
        if (chat is null || chat.Leader == "")
            throw new ApiError(400, "群聊不存在或已退出");
        if (uid != chat.Leader && input.Kind != "leave")
            throw new ApiError(400, "只有群主可以操作");

        switch (input.Kind)
        {
            case "notice":
                if (!ValidString(input.Text, 500))
                    throw new ApiError(400, "公告最多 500 字");
                chat.Notice = input.Text.Trim();
                break;
            case "transfer":
                if (!chat.Members.Contains(input.Id) || input.Id == uid)
                    throw new ApiError(400, "请选择其他群成员");
                chat.Leader = input.Id;
                break;
            case "leave" or "remove":
                var target = input.Kind == "leave" ? uid : input.Id;
                if (target == chat.Leader)
                    throw new ApiError(400, "群主请先转让群主或解散群聊");
                if (!chat.Members.Remove(target))
                    throw new ApiError(400, "该成员不在群内");
                break;
            case "dissolve":
                chat.Members.Clear();
                break;
            default:
                throw new ApiError(400, "无效的群操作");
        }

        if (input.Kind != "notice")
            Db.GroupLinks.Remove(chat.Id);
        return new { id = chat.Id };
    }

    private object GroupCode(string uid, string action, Params input, long now)
    {
        if (action == "groupCode")
        {
            var chat = Db.FindChat(uid, input.Chat);
            if (chat is null || chat.Leader != uid)
                throw new ApiError(400, "请群主分享入群二维码");
            if (input.Kind == "revoke")
            {
                Db.GroupLinks.Remove(chat.Id);
                return new { };
            }
            if (!Db.GroupLinks.TryGetValue(chat.Id, out var link) || link.Until <= now || input.Kind == "reset")
            {
                link = new GroupInvite { Key = RandomKey(), Until = now + 7L * 24 * 60 * 60 * 1000 };
                Db.GroupLinks[chat.Id] = link;
            }
            return new { key = link.Key, until = link.Until };
        }

        foreach (var chat in Db.Chats)
        {
            if (!Db.GroupLinks.TryGetValue(chat.Id, out var link) || link.Key != input.Id ||
                link.Until <= now || chat.Members is not { Count: > 0 } || chat.Leader == "")
                continue;
            var joined = chat.Members.Contains(uid);
            if (action == "previewCode")
                return new { name = chat.Name, count = chat.Members.Count, owner = Db.User(chat.Leader)?.Name ?? "", joined };
            if (!joined)
                chat.Members.Add(uid);
            return new { id = chat.Id };
        }
        throw new ApiError(400, "群二维码已失效，请联系群主");
    }

    [GeneratedRegex(@"(?:^|[^a-zA-Z0-9_])@([a-zA-Z][a-zA-Z0-9_]*)")]
    private static partial Regex MentionPattern();

    private List<string> Mentions(Chat chat, string uid, string text)
    {
        var handles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (Match match in MentionPattern().Matches(text))
            handles.Add(match.Groups[1].Value);
        if (handles.Count == 0)
            return [];
        return chat.Members.FindAll(id => id != uid && Db.User(id) is { } user && handles.Contains(user.Handle));
    }

    private object ForwardBatch(string uid, Params input, long now)
    {
        var source = Db.FindChat(uid, input.Chat);
        var destination = Db.FindChat(uid, input.Id);
        if (source is null || destination is null || input.Ids is not { Count: >= 1 and <= 30 })
            throw new ApiError(400, "请选择会话和 1 至 30 条消息");
        var wanted = input.Ids.ToHashSet();
        var batch = new List<Message>(input.Ids.Count);
        foreach (var message in source.Messages)
        {
            if (!wanted.Contains(message.Id) || message.Revoked ||
                message.Kind is not ("text" or "image" or "video" or "file" or "voice"))
                continue;
            batch.Add(new Message
            {
                Id = "m_" + RandomKey(), From = uid, At = now, Kind = message.Kind,
                Text = message.Text, File = message.File, Name = message.Name, Size = message.Size
            });
        }
        if (batch.Count != input.Ids.Count)
            throw new ApiError(400, "有消息重复、已撤回或无法转发，请重新选择");
        destination.Messages.AddRange(batch);
        return new { count = batch.Count };
    }

    private object React(string uid, Params input)
    {
        var message = FindMessage(Db.FindChat(uid, input.Chat), input.Id);
        if (message is null || message.Kind == "points" || input.Text is not ("👍" or "❤️" or "😂" or "😮" or "👏" or "🎉"))
            throw new ApiError(400, "消息或回应无效");
        var reactions = message.Reactions ??= [];
        if (reactions.GetValueOrDefault(uid) == input.Text)
            reactions.Remove(uid);
        else
            reactions[uid] = input.Text;
        return new { };
    }

    private object PollAction(string uid, string action, Params input, long now)
    {
        var chat = Db.FindChat(uid, input.Chat);
        if (chat is null || chat.Leader == "")
            throw new ApiError(400, "仅群聊可投票");
        if (action == "poll")
        {
            var title = input.Text.Trim();
            if (title == "" || !ValidString(title, 100) || input.Options is not { Count: >= 2 and <= 8 })
                throw new ApiError(400, "请填写 100 字以内的主题和 2 至 8 个选项");
            var poll = new GroupPoll();
            foreach (var raw in input.Options)
            {
                var option = raw?.Trim() ?? "";
                if (option == "" || !ValidString(option, 60) || poll.Options.Contains(option))
                    throw new ApiError(400, "每个选项 1 至 60 字，不能重复");
                poll.Options.Add(option);
            }
            var id = "m_" + RandomKey();
            chat.Messages.Add(new Message { Id = id, From = uid, At = now, Text = title, Kind = "poll", Poll = poll });
            return new { id };
        }

        var message = FindMessage(chat, input.Id);
        if (message?.Poll is not { Closed: false } active)
            throw new ApiError(400, "投票不存在或已结束");
        if (action == "closePoll")
        {
            if (uid != message.From && uid != chat.Leader)
                throw new ApiError(400, "仅发起人或群主可结束投票");
            active.Closed = true;
        }
        else
        {
            if (input.Amount < 1 || input.Amount > active.Options.Count || active.Votes.GetValueOrDefault(uid) != 0)
                throw new ApiError(400, "选项无效或已投票");
            active.Votes[uid] = input.Amount;
        }
        return new { };
    }
}
