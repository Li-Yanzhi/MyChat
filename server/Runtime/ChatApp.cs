using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;

namespace MyChat;

internal sealed class ApiError(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}

internal sealed partial class ChatApp : BackgroundService
{
    internal static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        TypeInfoResolver = new DefaultJsonTypeInfoResolver().WithAddedModifier(type =>
        {
            // Keep optional message fields out of the space-limited database and sync payload.
            if (type.Type != typeof(Message)) return;
            foreach (var p in type.Properties)
            {
                if (p.Name is "file" or "name" or "reply") p.ShouldSerialize = (_, v) => v is not "";
                if (p.Name is "mentions" or "reactions") p.ShouldSerialize = (_, v) => v is System.Collections.ICollection { Count: > 0 };
            }
        })
    };
    private static readonly JsonSerializerOptions InputJson = new(Json) { RespectNullableAnnotations = true };
    private static readonly JsonDocumentOptions PrefsJson = new() { MaxDepth = 10_000 };
    private static readonly JsonSerializerOptions StateJson = new(Json) { MaxDepth = PrefsJson.MaxDepth + 1 };
    private readonly Storage disk;
    private readonly ILogger<ChatApp> log;
    private readonly string DataDir;
    private readonly string host;
    private readonly bool dev;
    private readonly string epoch = RandomKey();
    private readonly object Gate = new();
    private Database Db => disk.Db;
    private Accounts Cloud => Db.Cloud!;
    private long Version = NowMs;
    private long nextExpiry;
    private TaskCompletionSource changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Dictionary<string, DateTimeOffset> LastSeen = [];

    internal ChatApp(Storage storage, string dir, string host, bool dev, ILoggerFactory loggerFactory)
    {
        (disk, DataDir, this.host, this.dev) = (storage, dir, host, dev);
        log = loggerFactory.CreateLogger<ChatApp>();
        if (Db.Cloud == null)
        {
            if (Db.Users.Count != 1 || Db.Chats.Count != 1 || Db.Chats[0].Messages.Count != 0 ||
                Db.Files.Count != 0 || Db.Posts.Count != 0)
                throw new InvalidDataException("云端必须使用独立数据目录");
            Db.Cloud = new Accounts();
            Save();
        }
        adminUsers = ReadAdminUsers(Environment.GetEnvironmentVariable("MYCHAT_ADMIN_USER_IDS"));
        audit = loggerFactory.CreateLogger("MyChat.Operations");
        if (adminUsers.Count != 0) operations = new(log);
    }

    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static long NowSeconds => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    internal static string RandomKey() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(24));
    private static string Digest(string value) => WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    private static bool ValidString(string value, int max) => !value.Contains('\0') && value.EnumerateRunes().Count() <= max;
    private static bool ValidNonce(string value) => Regex.IsMatch(value, @"\A[a-zA-Z0-9_-]{16,64}\z");

    private void Save()
    {
        disk.Save(Version + 1);
        Bump();
    }

    private void Bump()
    {
        Version++;
        changed.SetResult();
        changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private void Touch(string uid)
    {
        if (!LastSeen.ContainsKey(uid)) Bump();
        LastSeen[uid] = DateTimeOffset.UtcNow;
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(UpdatePresenceAsync(stoppingToken), SendNotificationsAsync(stoppingToken));

    private async Task UpdatePresenceAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            lock (Gate)
            {
                var now = DateTimeOffset.UtcNow;
                foreach (var (id, last) in LastSeen)
                    if ((now - last).TotalSeconds > 45)
                    {
                        LastSeen.Remove(id);
                        Bump();
                    }
                ExpireCalls(now);
                if (nextExpiry != 0 && NowMs >= nextExpiry)
                {
                    nextExpiry = 0;
                    Bump();
                }
            }
        }
    }

    private string PrefsPath(string uid) => Path.Combine(DataDir, $"prefs-{uid}.json");

    internal static JsonDocument ParsePrefs(ReadOnlyMemory<byte> bytes)
    {
        var document = JsonDocument.Parse(bytes, PrefsJson);
        if (document.RootElement.ValueKind == JsonValueKind.Object) return document;
        document.Dispose();
        throw new JsonException("无效的 JSON 对象");
    }

    private byte[] Prefs(string uid)
    {
        try { return File.ReadAllBytes(PrefsPath(uid)); }
        catch (FileNotFoundException) { return "{}"u8.ToArray(); }
    }

    private object UpdatePrefs(HttpRequest request, string uid, byte[] body)
    {
        string tag = request.Headers["X-MyChat-Prefs"].ToString();
        if (tag != "")
        {
            if (request.Headers["X-MyChat-Actor"] != uid) throw new ApiError(403, "账号已改变");
            if (tag != Digest(Encoding.UTF8.GetString(Prefs(uid)))) throw new ApiError(409, "设置已在其他设备更新");
        }
        Storage.ReplaceFile(PrefsPath(uid), body);
        if (tag != "") Bump();
        return new { prefsTag = Digest(Encoding.UTF8.GetString(body)), version = Version };
    }

    private async Task<byte[]> PollAsync(HttpContext context, string uid, string session)
    {
        var query = context.Request.Query;
        long.TryParse(query["since"], out long since);
        Task? wait = null;
        lock (Gate)
        {
            if (query.ContainsKey("callable")) Advertise(uid, query["callable"] == "1");
            if (Version == since && (!query.ContainsKey("epoch") || query["epoch"] == epoch))
                wait = changed.Task;
        }
        if (wait != null)
        {
            try { await wait.WaitAsync(TimeSpan.FromSeconds(15), context.RequestAborted); }
            catch (TimeoutException) { /* An unchanged poll returns only the version. */ }
        }
        lock (Gate)
        {
            RequireSession(uid, session);
            if (wait != null && since == Version) return JsonSerializer.SerializeToUtf8Bytes(new { version = Version });
            return State(uid, query["epoch"] == epoch && since <= Version ? since : 0);
        }
    }

    private byte[] State(string uid, long since)
    {
        var bytes = Prefs(uid);
        using var prefs = ParsePrefs(bytes);
        var wallet = Wallet(uid, NowMs, out var next);
        if (next > 0 && (nextExpiry == 0 || next < nextExpiry)) nextExpiry = next;
        var chats = Db.Chats.Where(c => c.Members.Contains(uid)).Select(c => c with
        {
            Meeting = MeetingCount(c.Id),
            Receipts = c.Receipts.Where(r => c.Members.Contains(r.Key)).ToDictionary(r => r.Key,
                r => r.Key != uid && Db.ReadPrivate.GetValueOrDefault(r.Key) ? r.Value with { Read = 0 } : r.Value),
            DeltaCount = since > 0 ? c.Messages.Count : null,
            Messages = since > 0 ? c.Messages.FindAll(m => disk.Modified.GetValueOrDefault(m.Id) > since) : c.Messages
        });
        var users = Db.Users.Where(u => Db.Visible(uid, u.Id)).Select(u => u with
        {
            Blocked = uid == "owner" && u.Blocked,
            Online = LastSeen.ContainsKey(u.Id),
            Callable = LastSeen.ContainsKey(u.Id) && Callable(u.Id)
        });
        var pending = Cloud.Pending.GetValueOrDefault(uid);
        var requests = Db.Users.Where(u => pending?.Contains(u.Id) == true).Select(u => new
        {
            u.Id, u.Name, u.Handle, avatar = "a1", verification = Db.Greetings.GetValueOrDefault(uid + "/" + u.Id)
        });
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            epoch, readPrivate = Db.ReadPrivate.GetValueOrDefault(uid), wallet, version = Version,
            me = uid, users, chats, posts = Db.Posts.Where(p => Db.Friends(uid, p.From)),
            prefsTag = Digest(Encoding.UTF8.GetString(bytes)), prefs = prefs.RootElement, signals = SignalsFor(uid), requests
        }, StateJson);
    }
}
