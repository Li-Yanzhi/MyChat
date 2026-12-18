using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Data.Sqlite;

namespace MyChat;

internal sealed partial class ChatApp
{
    private const string ServerVersion = "1.6.0";
    private const string DesktopVersion = "1.6.0";
    private static readonly Assembly Client = typeof(ChatApp).Assembly;
    private static readonly Dictionary<string, string> Assets = Client.GetManifestResourceNames()
        .Where(n => n.StartsWith("web/", StringComparison.Ordinal))
        .ToDictionary(n => n[3..].Replace('\\', '/'));
    private static readonly FileExtensionContentTypeProvider ContentTypes = new();
    private readonly string? downloads = Environment.GetEnvironmentVariable("MYCHAT_DOWNLOADS");

    internal async Task HandleAsync(HttpContext context)
    {
        operations?.Observe(context);
        try
        {
            var response = context.Response;
            var h = response.Headers;
            h.ContentSecurityPolicy = "default-src 'none'; worker-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
                $"style-src 'self' 'unsafe-inline'; connect-src 'self' blob: data: {(dev ? "ws" : "wss")}://{host}; " +
                "img-src 'self' blob: data:; font-src 'self' data:; media-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
            h["Cross-Origin-Resource-Policy"] = "same-origin";
            h.XContentTypeOptions = "nosniff";
            h["Referrer-Policy"] = "no-referrer";
            h.CacheControl = "no-store";
            var request = context.Request;
            var path = request.Path.Value ?? "";
            if (path == "/healthz")
            {
                await response.WriteAsJsonAsync(new { status = "ok", version = ServerVersion });
                return;
            }
            if (!dev) h.StrictTransportSecurity = "max-age=31536000";
            string origin = request.Headers.Origin.ToString();
            if (!string.Equals(request.Host.Value, host, StringComparison.OrdinalIgnoreCase) ||
                (origin != "" || path is "/api/meeting" or "/api/relay") && origin != (dev ? "http://" : "https://") + host)
                throw new ApiError(403, "请从 MyChat 正式地址访问");
            if (request.Method is not ("GET" or "HEAD") &&
                (request.Method != "POST" || request.Headers["X-MyChat-Client"] != "1"))
                throw new ApiError(403, "请求来源无效");
            if (path is "/admin" || path.StartsWith("/admin/", StringComparison.Ordinal))
            {
                lock (Gate) RequireAdmin(request);
                await ServeFileAsync(context, path is "/admin" or "/admin/" ? "/admin/index.html" : path);
            }
            else if (path.StartsWith("/api/admin/", StringComparison.Ordinal))
                await AdminApiAsync(context, path[11..]);
            else if (!path.StartsWith("/api/", StringComparison.Ordinal))
                await ServeFileAsync(context, path);
            else
                await ApiAsync(context, path[5..]);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { }
        catch (ApiError error) { await FailAsync(context, error.Status, error.Message); }
        catch (BadHttpRequestException error)
        {
            await FailAsync(context, error.StatusCode, "请求内容过大或不完整");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or SqliteException or InvalidDataException or JsonException)
        {
            log.LogError(error, "读写聊天数据失败");
            await FailAsync(context, 500, "读写聊天数据失败，请检查可用磁盘空间和目录权限");
        }
    }

    private static Task FailAsync(HttpContext context, int status, string message)
    {
        if (context.Response.HasStarted)
        {
            context.Abort();
            return Task.CompletedTask;
        }
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(new { error = message });
    }

    private async Task ServeFileAsync(HttpContext context, string path)
    {
        if (context.Request.Method is not ("GET" or "HEAD")) throw new ApiError(404, "文件不存在");
        if (path.StartsWith("/downloads/", StringComparison.Ordinal))
        {
            string name = path[11..];
            if (string.IsNullOrEmpty(downloads) || name is not ("MyChat-macOS-arm64.dmg" or "MyChat-macOS-arm64.zip"
                or "MyChat-Windows-x64.zip" or "MyChat-Setup-x64.exe" or "SHA256SUMS"
                or "MyChat-macOS-arm64.zip.sig" or "MyChat-Setup-x64.exe.sig"))
                throw new ApiError(404, "文件不存在");
            string file = Path.GetFullPath(Path.Combine(downloads, name));
            if (!File.Exists(file)) throw new ApiError(404, "文件不存在");
            await Results.File(file, "application/octet-stream", name, enableRangeProcessing: true).ExecuteAsync(context);
            return;
        }
        if (path == "/") path = "/index.html";
        if (!Assets.TryGetValue(path, out var key)) throw new ApiError(404, "文件不存在");
        using var stream = Client.GetManifestResourceStream(key)!;
        if (path == "/index.html")
        {
            using var reader = new StreamReader(stream);
            string page = reader.ReadToEnd().Replace("<head>", $"<head><meta name=\"mychat-version\" content=\"{ServerVersion}\">");
            if (string.IsNullOrEmpty(downloads)) page = page.Replace("<body>", "<body data-web-only=\"true\">");
            context.Response.ContentType = "text/html; charset=utf-8";
            await context.Response.WriteAsync(page);
            return;
        }
        context.Response.ContentType = ContentTypes.TryGetContentType(path, out var mime) ? mime : "application/octet-stream";
        context.Response.ContentLength = stream.Length;
        if (context.Request.Method == "GET") await stream.CopyToAsync(context.Response.Body, context.RequestAborted);
    }

    private async Task ApiAsync(HttpContext context, string action)
    {
        var request = context.Request;
        var response = context.Response;
        if (action == "version" && request.Method == "GET")
        {
            await response.WriteAsJsonAsync(new { server = ServerVersion, macOS = DesktopVersion, windows = DesktopVersion });
            return;
        }
        string? token = request.Cookies[CookieName];
        string session = Digest(token ?? "");
        if (action is "register" or "login" or "reset" or "logout")
        {
            if (request.Method != "POST") throw new ApiError(405, "仅支持 POST");
            await AuthAsync(context, action, token == null ? null : session);
            return;
        }
        string uid;
        bool valid;
        lock (Gate)
        {
            uid = Db.Sessions.GetValueOrDefault(session, "");
            valid = token?.Length == 32 && ValidSession(uid, session);
            if (action != "session")
            {
                if (!valid) throw new ApiError(401, "登录已失效，请重新登录");
                if (request.Method == "POST") Limit("write:" + session, 200, 60, "操作过于频繁");
                Touch(uid);
            }
        }
        if (action == "session")
        {
            await response.WriteAsJsonAsync(new { loggedIn = valid });
            return;
        }
        if (request.Method == "GET" && action == "meeting") await MeetingAsync(context, uid, session);
        else if (request.Method == "GET" && action == "relay") await RelayAsync(context, uid, session);
        else if (request.Method is "GET" or "HEAD" && action.StartsWith("file/", StringComparison.Ordinal))
            await DownloadAsync(context, uid, action[5..]);
        else if (request.Method == "GET" && action == "state")
        {
            var state = await PollAsync(context, uid, session);
            response.ContentType = "application/json; charset=utf-8";
            await response.Body.WriteAsync(state, context.RequestAborted);
        }
        else if (request.Method != "POST") throw new ApiError(405, "不支持此请求方法");
        else if (action == "upload") await UploadAsync(context, uid, session);
        else
        {
            if (!request.HasJsonContentType()) throw new ApiError(415, "请使用 JSON 请求");
            int limit = action switch { "prefs" => 512 << 10, "signal" => 100 << 10, _ => 256 << 10 };
            var (input, body) = await ReadInputAsync(context, limit, action == "prefs");
            object result;
            lock (Gate)
            {
                RequireSession(uid, session);
                result = Dispatch(request, uid, session, action, input, body);
            }
            await response.WriteAsJsonAsync(result, Json);
        }
    }

    private static async Task<(Params, byte[])> ReadInputAsync(HttpContext context, int limit, bool prefs = false)
    {
        byte[] body = await ReadBodyAsync(context, limit);
        try
        {
            if (prefs)
            {
                using var doc = ParsePrefs(body);
                return (new Params(), body);
            }
            var input = JsonSerializer.Deserialize<Params>(body, InputJson);
            if (input == null || input.Acks.Contains(null!) || input.Members.Contains(null!) || input.Add.Contains(null!) ||
                input.Files.Contains(null!) || input.Options.Contains(null!) || input.Ids.Contains(null!))
                throw new ApiError(400, "请求参数有误");
            return (input, body);
        }
        catch (JsonException) { throw new ApiError(400, "无效的 JSON 对象或请求参数"); }
    }

    private static async Task<byte[]> ReadBodyAsync(HttpContext context, int limit)
    {
        var request = context.Request;
        if (request.ContentLength > limit) throw new ApiError(413, "请求内容过大");
        using var stream = new MemoryStream();
        var buffer = new byte[Math.Min(limit + 1, 8192)];
        int count;
        while ((count = await request.Body.ReadAsync(buffer, context.RequestAborted)) != 0)
        {
            if (stream.Length + count > limit) throw new ApiError(413, "请求内容过大");
            stream.Write(buffer, 0, count);
        }
        return stream.ToArray();
    }

    private object Dispatch(HttpRequest request, string uid, string session, string action, Params input, byte[] body)
    {
        bool allowed = action switch
        {
            "access" or "lan" or "join" => false,
            "signal" => Db.Friends(uid, input.To),
            "chat" or "edit" => input.Members.Concat(input.Add).All(id => Db.Friends(uid, id)),
            "like" or "comment" or "removePost" => Db.Posts.Any(p => p.Id == input.Id && Db.Friends(uid, p.From)),
            _ => true
        };
        if (!allowed) throw new ApiError(403, "仅限好友或会话成员使用");
        switch (action)
        {
            case "pushConfig" or "subscribe" or "unsubscribe": return PushConfig(action, session, input);
            case "security": return SecurityInfo(uid, input);
            case "registerKey" or "setOTP" or "securitySetup" or "disableOTP" or "recoveryCodes":
                Limit("security:" + uid, 12, 600, "请稍后重试");
                break;
            case "ack":
                if (Ack(uid, input)) Save();
                return new { };
            case "devices" or "signoutDevice": return Devices(uid, session, action, input.Id);
            case "signal": return QueueSignal(uid, session, input);
            case "prefs": return UpdatePrefs(request, uid, body);
        }
        var chat = Db.FindChat(uid, input.Chat);
        int count = chat?.Messages.Count ?? 0;
        var result = Mutate(uid, action, input);
        Save();
        if (chat != null && chat.Messages.Count > count) NotifyMembers(uid, chat);
        return result;
    }
}
