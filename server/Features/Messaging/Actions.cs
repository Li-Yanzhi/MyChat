using System.Text.RegularExpressions;

namespace MyChat;

internal sealed partial class ChatApp
{
    [GeneratedRegex(@"\A[A-Za-z0-9-]{1,40}\z")]
    private static partial Regex AvatarName();

    internal object Mutate(string uid, string action, Params input)
    {
        if (!ValidString(input.Text, 16_000))
            throw new ApiError(400, "消息请控制在 16000 个字符以内");

        var now = NowMs;
        return action switch
        {
            "securitySetup" or "recoveryCodes" or "setOTP" or "registerKey" or "disableOTP"
                => SecurityAction(uid, action, input),
            "points" or "settle" => PointAction(uid, action, input, now),
            "friend" or "answerFriend" => FriendAction(uid, action, input),
            "profile" => UpdateProfile(uid, input),
            "groupCode" or "joinCode" or "previewCode" => GroupCode(uid, action, input, now),
            "group" => ManageGroup(uid, input),
            "chat" or "edit" => EditChat(uid, action, input),
            "poll" or "vote" or "closePoll" => PollAction(uid, action, input, now),
            "react" => React(uid, input),
            "forwardBatch" => ForwardBatch(uid, input, now),
            "readPrivacy" => SetReadPrivacy(uid, input),
            "send" => SendMessage(uid, input, now),
            "revoke" => RevokeMessage(uid, input),
            "post" => CreatePost(uid, input, now),
            "like" or "comment" or "removePost" => PostAction(uid, action, input, now),
            _ => throw new ApiError(400, "不支持此操作")
        };
    }

    private object UpdateProfile(string uid, Params input)
    {
        var name = input.Name?.Trim() ?? "";
        if (name == "" || !ValidString(name, 40) || name.Contains('\r') || name.Contains('\n'))
            throw new ApiError(400, "昵称需为 1 至 40 个字符");
        if (!ValidString(input.Bio, 160))
            throw new ApiError(400, "个性签名不能超过 160 个字符");
        var avatar = input.Avatar == "" ? "a2" : input.Avatar;
        if (!AvatarName().IsMatch(avatar) && (uid == "" || Readable(uid, avatar)?.Kind != "image"))
            throw new ApiError(400, "头像无效");
        if (!ValidString(input.Region, 48) || input.Region.Contains('\r') || input.Region.Contains('\n') ||
            input.Gender is not ("" or "男" or "女" or "其他"))
            throw new ApiError(400, "请检查地区和性别");

        var user = Db.User(uid)!;
        user.Region = input.Region.Trim();
        user.Gender = input.Gender;
        user.Name = name;
        user.Avatar = avatar;
        user.Bio = input.Bio;
        return new { };
    }

    private List<string> AddMembers(List<string> current, List<string> additions)
    {
        List<string> members = [.. current];
        foreach (var id in additions)
        {
            if (Db.User(id) is null)
                throw new ApiError(400, "找不到联系人");
            if (!members.Contains(id))
                members.Add(id);
        }
        return members;
    }

    private object EditChat(string uid, string action, Params input)
    {
        var name = input.Name?.Trim() ?? "";
        if (!ValidString(name, 120))
            throw new ApiError(400, "群聊名称不能超过 120 个字符");
        if (action == "chat")
            return new { id = Db.MakeChat(AddMembers([uid], input.Members ?? []), name) };

        var chat = Db.FindChat(uid, input.Chat) ?? throw new ApiError(400, "会话不存在或没有权限");
        if (chat.Leader != "" && chat.Leader != uid)
            throw new ApiError(400, "仅群主可以修改群聊");
        var members = AddMembers(chat.Members, input.Add ?? []);
        if (chat.Leader == "")
        {
            // Never expose a direct chat's history to the new group.
            if (members.Count == chat.Members.Count)
                throw new ApiError(400, "请添加新成员");
            members.RemoveAll(id => id == uid);
            members.Insert(0, uid);
            return new { id = Db.MakeChat(members, name) };
        }

        chat.Members = members;
        if (input.Name is not null)
            chat.Name = name;
        return new { id = chat.Id };
    }

    private static Message? FindMessage(Chat? chat, string id) =>
        chat?.Messages.Find(m => m.Id == id && !m.Revoked);

    private object SendMessage(string uid, Params input, long now)
    {
        var chat = Db.FindChat(uid, input.Chat) ?? throw new ApiError(400, "会话不存在或没有权限");
        string id;
        if (input.Id == "")
        {
            id = "m_" + RandomKey();
        }
        else
        {
            if (!ValidNonce(input.Id) || input.Actor != uid)
                throw new ApiError(400, "发送账号或消息编号无效");
            id = "m_" + Digest($"send/{uid}/{chat.Id}/{input.Id}");
            var previous = chat.Messages.Find(m => m.Id == id);
            if (previous is not null)
            {
                if (!previous.Revoked && (previous.Text != input.Text || previous.File != input.File ||
                    previous.Reply != input.Reply || input.Kind != "" && previous.Kind != input.Kind))
                    throw new ApiError(400, "请求编号已使用");
                return new { id };
            }
        }
        if (input.Reply != "" && FindMessage(chat, input.Reply) is null)
            throw new ApiError(400, "原消息已撤回或不存在");

        var message = new Message { Id = id, From = uid, At = now, Text = input.Text, Reply = input.Reply, Kind = "text" };
        if (input.Kind == "sealed")
        {
            if (input.Audience is null || !input.Audience.SequenceEqual(chat.Members) || input.Reply != "" || input.Id == "")
                throw new ApiError(400, "成员已变化，请重新加密");
            if (chat.Members.Any(member => Security(member).Public == ""))
                throw new ApiError(400, "成员尚未设置加密身份");
            if (input.File != "")
            {
                if (!Db.Files.TryGetValue(input.File, out var file) || file.Owner != uid ||
                    file.Name != "message.pgp" || input.Text != "")
                    throw new ApiError(400, "请上传密文附件");
                message.File = input.File;
            }
            else if (!input.Text.StartsWith("-----BEGIN PGP MESSAGE-----", StringComparison.Ordinal))
                throw new ApiError(400, "密文格式无效");
            message.Kind = "sealed";
        }
        else if (input.File == "")
        {
            if (input.Kind is not ("" or "text"))
                throw new ApiError(400, "缺少附件");
            if (string.IsNullOrWhiteSpace(input.Text))
                throw new ApiError(400, "不能发送空消息");
            if (chat.Leader != "")
                message.Mentions = Mentions(chat, uid, input.Text);
        }
        else
        {
            var file = Readable(uid, input.File) ?? throw new ApiError(400, "文件不存在或没有权限");
            var kind = input.Kind == "" ? file.Kind : input.Kind;
            if (kind != "file" && kind != file.Kind && !(kind == "voice" && file.Kind == "video"))
                throw new ApiError(400, "附件类型不匹配");
            message.Kind = kind;
            message.File = file.Id;
            message.Name = file.Name;
            message.Size = file.Size;
        }

        chat.Messages.Add(message);
        return new { id };
    }

    private object RevokeMessage(string uid, Params input)
    {
        var messages = Db.FindChat(uid, input.Chat)?.Messages;
        var index = messages?.FindIndex(m => m.Id == input.Id && m.From == uid && !m.Revoked) ?? -1;
        if (messages is null || index < 0)
            throw new ApiError(400, "只能撤回自己发送的消息");
        var message = messages[index];
        if (message.Poll is not null)
            throw new ApiError(400, "请结束投票");
        if (message.Kind == "points")
            throw new ApiError(400, "积分交易不能撤回");
        messages[index] = new Message { Id = message.Id, From = uid, At = message.At, Kind = "text", Revoked = true };
        return new { };
    }

    private object CreatePost(string uid, Params input, long now)
    {
        var files = input.Files ?? [];
        if (files.Count > 9 || files.Count == 0 && string.IsNullOrWhiteSpace(input.Text))
            throw new ApiError(400, "请填写内容或选择至多 9 张图片");
        if (files.Any(id => string.IsNullOrEmpty(id) || Readable(uid, id)?.Kind != "image"))
            throw new ApiError(400, "图片不存在或没有权限");
        var post = new Post { Id = "p_" + RandomKey(), From = uid, At = now, Text = input.Text, Files = [.. files] };
        Db.Posts.Add(post);
        return new { id = post.Id };
    }

    private object PostAction(string uid, string action, Params input, long now)
    {
        var post = Db.Posts.Find(p => p.Id == input.Id) ?? throw new ApiError(400, "动态已删除或不存在");
        switch (action)
        {
            case "like":
                if (!post.Likes.Remove(uid))
                    post.Likes.Add(uid);
                break;
            case "comment":
                if (string.IsNullOrWhiteSpace(input.Text))
                    throw new ApiError(400, "评论不能为空");
                post.Comments.Add(new Comment { From = uid, At = now, Text = input.Text });
                break;
            case "removePost":
                if (post.From != uid)
                    throw new ApiError(400, "只能删除自己发布的动态");
                Db.Posts.Remove(post);
                break;
        }
        return new { };
    }
}
