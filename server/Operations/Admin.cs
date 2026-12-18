using System.Diagnostics;
using System.Text.Json;

namespace MyChat;

/// <summary>Changes account access or revokes the existing sessions of an account.</summary>
internal sealed record AdminUserActionRequest(string Id, string Action);

/// <summary>Account metadata visible to administrators, without credentials or content.</summary>
internal sealed record AdminUserResponse(string Id, string Handle, string Name, bool Blocked, bool Administrator,
    bool Online, int ActiveSessions);

/// <summary>Deduplicated totals for a stored attachment category.</summary>
internal sealed record AdminAttachmentResponse(int Count, long Bytes);

/// <summary>Point-in-time application totals from the current instance.</summary>
internal sealed record AdminApplicationResponse(DateTimeOffset SampledAt, int Accounts, int BlockedAccounts,
    int OnlineAccounts, int Conversations, int Messages, int MessagesWithAttachments,
    Dictionary<string, int> MessagesByType, int Attachments, long AttachmentBytes,
    Dictionary<string, AdminAttachmentResponse> AttachmentsByType);

/// <summary>Current service, traffic and application status.</summary>
internal sealed record AdminStatusResponse(string Status, string Version, AdminRuntimeResponse Runtime,
    AdminTrafficResponse Traffic, AdminApplicationResponse Application);

internal sealed partial class ChatApp
{
    private readonly HashSet<string> adminUsers;
    private readonly ILogger audit;
    private readonly OperationsMonitor? operations;
    private AdminApplicationResponse? appSample;
    private long appSampleTimestamp;

    private HashSet<string> ReadAdminUsers(string? configured)
    {
        if (string.IsNullOrWhiteSpace(configured)) return [];
        var users = configured.Split(',', StringSplitOptions.TrimEntries).ToHashSet(StringComparer.Ordinal);
        var registered = Cloud.Logins.Values.Select(l => l.Uid).ToHashSet(StringComparer.Ordinal);
        if (users.Any(id => id is "" or "owner" || !registered.Contains(id) || Db.User(id) is not { Blocked: false }))
            throw new InvalidDataException("MYCHAT_ADMIN_USER_IDS 必须填写已注册且未停用的用户 ID，以逗号分隔");
        return users;
    }

    private string RequireAdmin(HttpRequest request)
    {
        if (operations is null) throw new ApiError(404, "管理后台未启用");
        if (request.Cookies[CookieName] is not { Length: 32 } token)
            throw new ApiError(401, "请在 MyChat 首页登录后打开管理后台");
        string session = Digest(token);
        string uid = Db.Sessions.GetValueOrDefault(session, "");
        if (!ValidSession(uid, session)) throw new ApiError(401, "登录已失效，请重新登录");
        if (!adminUsers.Contains(uid)) throw new ApiError(403, "此账号没有管理权限");
        return uid;
    }

    private async Task AdminApiAsync(HttpContext context, string action)
    {
        var request = context.Request;
        if (action is "status" or "users")
        {
            object result;
            bool writesStopped;
            lock (Gate)
            {
                RequireAdmin(request);
                if (!HttpMethods.IsGet(request.Method)) throw new ApiError(405, "仅支持 GET");
                result = action == "users" ? AdminUsers() : ApplicationMetrics();
                writesStopped = disk.WritesStopped;
            }
            if (result is AdminApplicationResponse application)
            {
                var monitor = operations!;
                result = new AdminStatusResponse(writesStopped ? "storage-write-stopped" : "ok", ServerVersion,
                    monitor.Runtime(DataDir), monitor.Traffic(), application);
            }
            await context.Response.WriteAsJsonAsync(result, Json, context.RequestAborted);
            return;
        }

        lock (Gate)
        {
            string actor = RequireAdmin(request);
            if (action != "users/action") throw new ApiError(404, "未找到管理接口");
            if (!HttpMethods.IsPost(request.Method)) throw new ApiError(405, "仅支持 POST");
            Limit("admin-write:" + actor, 30, 60, "管理操作过于频繁");
        }
        if (!request.HasJsonContentType()) throw new ApiError(415, "请使用 JSON 请求");
        var bytes = await ReadBodyAsync(context, 2048);
        AdminUserActionRequest? input;
        try { input = JsonSerializer.Deserialize<AdminUserActionRequest>(bytes, InputJson); }
        catch (JsonException) { throw new ApiError(400, "无效的管理请求"); }
        if (input is null || string.IsNullOrWhiteSpace(input.Id) ||
            input.Action is not ("disable" or "enable" or "signout"))
            throw new ApiError(400, "无效的用户 ID 或管理操作");

        AdminUserResponse updated;
        lock (Gate) updated = ManageUser(RequireAdmin(request), input);
        await context.Response.WriteAsJsonAsync(updated, Json, context.RequestAborted);
    }

    private AdminUserResponse[] AdminUsers()
    {
        long now = NowSeconds;
        var sessions = Db.Sessions.Where(entry => Cloud.Expires.GetValueOrDefault(entry.Key) > now)
            .CountBy(entry => entry.Value).ToDictionary();
        return Cloud.Logins.OrderBy(entry => entry.Key, StringComparer.Ordinal)
            .Select(entry => UserSummary(entry.Key, RegisteredProfile(entry.Value.Uid),
                sessions.GetValueOrDefault(entry.Value.Uid))).ToArray();
    }

    private Profile RegisteredProfile(string id) =>
        Db.User(id) ?? throw new InvalidDataException("已注册账号缺少用户资料");

    private AdminUserResponse UserSummary(string handle, Profile user, int sessions) =>
        new(user.Id, handle, user.Name, user.Blocked, adminUsers.Contains(user.Id),
            !user.Blocked && LastSeen.ContainsKey(user.Id), user.Blocked ? 0 : sessions);

    private AdminUserResponse ManageUser(string actor, AdminUserActionRequest input)
    {
        string id = input.Id;
        var login = Cloud.Logins.FirstOrDefault(entry => entry.Value.Uid == id);
        if (login.Value is null) throw new ApiError(404, "未找到注册账号");
        if (adminUsers.Contains(id)) throw new ApiError(403, "不能在后台更改管理员账号");

        var user = RegisteredProfile(id);
        bool blocked = input.Action switch { "disable" => true, "enable" => false, _ => user.Blocked };
        var sessions = Db.Sessions.Where(entry => entry.Value == id).Select(entry => entry.Key).ToArray();
        bool revoke = input.Action is "disable" or "signout";
        if (blocked != user.Blocked || revoke && sessions.Length != 0)
        {
            user.Blocked = blocked;
            if (revoke)
                foreach (string session in sessions) ExpireDevice(session);
            Save();
            if (revoke) LastSeen.Remove(id);
            appSample = null;
            audit.LogInformation("管理员 {ActorId} 执行 {Action}，目标 {TargetId}，撤销会话 {RevokedSessions}",
                actor, input.Action, id, revoke ? sessions.Length : 0);
        }
        long now = NowSeconds;
        return UserSummary(login.Key, user, revoke ? 0 : sessions.Count(session => Cloud.Expires.GetValueOrDefault(session) > now));
    }

    private AdminApplicationResponse ApplicationMetrics()
    {
        long timestamp = Stopwatch.GetTimestamp();
        if (appSample is not null && Stopwatch.GetElapsedTime(appSampleTimestamp, timestamp) < OperationsMonitor.SampleInterval)
            return appSample;

        var profiles = Cloud.Logins.Values.Select(l => RegisteredProfile(l.Uid)).ToArray();
        var messagesByType = new Dictionary<string, int>();
        int messages = 0, withAttachments = 0;
        foreach (var chat in Db.Chats)
            foreach (var message in chat.Messages)
            {
                string kind = message.Revoked ? "revoked" : string.IsNullOrEmpty(message.Kind) ? "unknown" : message.Kind;
                messagesByType[kind] = messagesByType.GetValueOrDefault(kind) + 1;
                messages++;
                if (!string.IsNullOrEmpty(message.File)) withAttachments++;
            }
        var filesByType = Db.Files.Values.GroupBy(file => string.IsNullOrEmpty(file.Kind) ? "unknown" : file.Kind)
            .ToDictionary(group => group.Key, group => new AdminAttachmentResponse(group.Count(), group.Sum(file => file.Size)));
        appSample = new(DateTimeOffset.UtcNow, profiles.Length, profiles.Count(user => user.Blocked),
            profiles.Count(user => !user.Blocked && LastSeen.ContainsKey(user.Id)), Db.Chats.Count, messages,
            withAttachments, messagesByType, Db.Files.Count, filesByType.Values.Sum(file => file.Bytes), filesByType);
        appSampleTimestamp = timestamp;
        return appSample;
    }
}
