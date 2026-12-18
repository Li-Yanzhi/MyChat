using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using OtpNet;

namespace MyChat;

internal sealed record SecurityRecord
{
    public string Public { get; set; } = "";
    public string Otp { get; set; } = "";
    public string Pending { get; set; } = "";
    public long Until { get; set; }
    public long Last { get; set; }
    public List<string> Codes { get; set; } = [];

    public bool Verify(string code)
    {
        if (Otp == "" || code.Length != 6) return false;
        var totp = new Totp(Base32Encoding.ToBytes(Otp));
        if (!totp.VerifyTotp(code, out long step, new VerificationWindow(1, 1)) || step <= Last) return false;
        Last = step;
        return true;
    }
}

internal sealed partial class ChatApp
{
    private string CookieName => dev ? "mychat-test" : "__Host-mychat";
    private readonly Dictionary<string, (long Start, int Count)> limits = [];
    private readonly SemaphoreSlim hashing = new(1, 1);

    private void Limit(string key, int count, int seconds, string error = "尝试次数过多，请稍后再试")
    {
        long now = NowSeconds;
        if (limits.Count > 5000)
        {
            foreach (var (k, v) in limits)
                if (now - v.Start >= 3600) limits.Remove(k);
            if (limits.Count > 5000) throw new ApiError(429, error);
        }
        var bucket = limits.GetValueOrDefault(key);
        if (now - bucket.Start >= seconds) bucket = (now, 0);
        if (bucket.Count >= count) throw new ApiError(429, error);
        limits[key] = (bucket.Start, bucket.Count + 1);
    }

    private static string PasswordHash(string password, string salt) =>
        WebEncoders.Base64UrlEncode(Rfc2898DeriveBytes.Pbkdf2(password, Encoding.UTF8.GetBytes(salt),
            600_000, HashAlgorithmName.SHA256, 32));

    private static bool EqualHash(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(left), Encoding.UTF8.GetBytes(right));

    private bool ValidSession(string uid, string session) =>
        Db.Sessions.GetValueOrDefault(session) == uid && Cloud.Expires.GetValueOrDefault(session) > NowSeconds &&
        Db.User(uid) is { Blocked: false };

    private void RequireSession(string uid, string session)
    {
        if (!ValidSession(uid, session)) throw new ApiError(401, "登录已失效，请重新登录");
    }

    private void ExpireDevice(string session)
    {
        Db.Push.Remove(session);
        Db.Devices.Remove(session);
        Cloud.Expires.Remove(session);
        Db.Sessions.Remove(session);
    }

    private async Task AuthAsync(HttpContext context, string action, string? session)
    {
        const int age = 7 * 24 * 3600;
        var cookie = new CookieOptions
        {
            Path = "/", Secure = !dev, HttpOnly = true, SameSite = SameSiteMode.Strict,
            MaxAge = TimeSpan.FromSeconds(age)
        };
        if (action == "logout")
        {
            if (session != null)
            {
                lock (Gate)
                {
                    ExpireDevice(session);
                    Save();
                }
            }
            context.Response.Cookies.Delete(CookieName, cookie);
            await context.Response.WriteAsJsonAsync(new { });
            return;
        }
        var (input, _) = await ReadInputAsync(context, 2048);
        string handle = input.Handle.Trim().ToLowerInvariant(), name = input.Name?.Trim() ?? "";
        if (!Regex.IsMatch(handle, @"\A[a-z][a-z0-9_]{2,23}\z") || Encoding.UTF8.GetByteCount(input.Password) > 256 ||
            input.Password.EnumerateRunes().Count() < 10 || !ValidString(name, 40) || name.Contains('\r') || name.Contains('\n'))
            throw new ApiError(400, "账号需以字母开头，共 3–24 位。密码至少 10 位，昵称最多 40 字。");

        var ip = context.Connection.RemoteIpAddress;
        if (!dev && context.Request.Headers.TryGetValue("X-Forwarded-For", out var forwarded))
        {
            string last = forwarded.ToString().Split(',')[^1].Trim();
            if (IPAddress.TryParse(last, out var address)) ip = address;
            else if (IPEndPoint.TryParse(last, out var endpoint)) ip = endpoint.Address;
        }
        lock (Gate)
        {
            Limit("ip:" + ip, 30, 600);
            Limit("user:" + handle, 12, 600);
            if (action == "register") Limit("reg:" + ip, 10, 3600);
        }
        if (!hashing.Wait(0)) throw new ApiError(429, "登录服务忙，请稍后再试");
        string token = RandomKey();
        try
        {
            LoginRecord? record;
            lock (Gate) record = Cloud.Logins.GetValueOrDefault(handle);
            bool exists = record != null;
            record ??= new LoginRecord("u_" + RandomKey(), RandomKey(), "");
            string hash = PasswordHash(input.Password, record.Salt);
            lock (Gate)
            {
                string uid = record.Uid;
                if (action == "reset")
                {
                    var rec = Security(uid);
                    if (!exists || Db.User(uid) is not { Blocked: false } || !ConsumeRecovery(rec, input.Recovery))
                        throw new ApiError(401, "账号或恢复码无效");
                    Cloud.Logins[handle] = record with { Hash = hash };
                    Db.Security[uid] = new SecurityRecord { Public = rec.Public };
                    foreach (var (key, owner) in Db.Sessions)
                        if (owner == uid) ExpireDevice(key);
                }
                else if (action == "register")
                {
                    if (exists) throw new ApiError(409, "该账号已被注册");
                    if (Cloud.Logins.Count >= 500) throw new ApiError(503, "当前注册人数已达上限");
                    Cloud.Logins[handle] = record with { Hash = hash };
                    Db.Users.Add(new Profile
                    {
                        Id = uid, Handle = handle, Name = name == "" ? handle : name, Avatar = $"a{Db.Users.Count % 16 + 1}"
                    });
                    Db.MakeChat([uid], "");
                }
                else
                {
                    if (!exists || !EqualHash(record.Hash, hash) || Db.User(uid) is not { Blocked: false })
                        throw new ApiError(401, "账号或密码错误");
                    var rec = Security(uid);
                    if (rec.Otp != "" && !rec.Verify(input.Code) && !ConsumeRecovery(rec, input.Code))
                        throw new ApiError(401, "请输入有效的动态验证码或恢复码");
                }
                long now = NowSeconds;
                foreach (var (key, expiry) in Cloud.Expires)
                    if (expiry <= now) ExpireDevice(key);
                string digest = Digest(token);
                Db.Sessions[digest] = uid;
                Cloud.Expires[digest] = now + age;
                Db.Devices[digest] = new DeviceInfo(DeviceName(context.Request.Headers.UserAgent.ToString()), now * 1000);
                Save();
            }
        }
        finally { hashing.Release(); }
        context.Response.Cookies.Append(CookieName, token, cookie);
        await context.Response.WriteAsJsonAsync(new { ok = true });
    }

    private static string DeviceName(string agent)
    {
        if (agent.Contains("MyChatMac/")) return "MyChat · macOS";
        if (agent.Contains("MyChatWindows/")) return "MyChat · Windows";
        string? os = new[] { "iPad", "iPhone", "Android", "Macintosh", "Windows", "Linux" }.FirstOrDefault(agent.Contains);
        string browser = agent.Contains("Edg/") ? "Edge" : agent.Contains("Firefox/") ? "Firefox" :
            agent.Contains("Chrome/") ? "Chrome" : agent.Contains("Safari/") ? "Safari" : "浏览器";
        return os == null ? browser : browser + " · " + os;
    }

    private object Devices(string uid, string session, string action, string id)
    {
        var active = Db.Sessions.Where(x => x.Value == uid && Cloud.Expires.GetValueOrDefault(x.Key) > NowSeconds);
        if (action == "signoutDevice")
        {
            var other = active.FirstOrDefault(x => x.Key != session && Digest("device/" + x.Key) == id);
            if (other.Key == null) throw new ApiError(400, "请选择其他已登录的设备");
            ExpireDevice(other.Key);
            Save();
            return new { };
        }
        var items = active.Select(x => new
        {
            id = Digest("device/" + x.Key), current = x.Key == session, until = Cloud.Expires[x.Key] * 1000,
            name = Db.Devices.GetValueOrDefault(x.Key)?.Name ?? "旧版登录",
            created = Db.Devices.GetValueOrDefault(x.Key)?.Created ?? 0
        }).OrderByDescending(d => d.current).ThenByDescending(d => d.created).ToArray();
        return new { items };
    }

    private SecurityRecord Security(string uid) => Db.Security.GetValueOrDefault(uid) ?? new SecurityRecord();

    private static bool ConsumeRecovery(SecurityRecord record, string code)
    {
        if (code.Length < 20) return false;
        var digest = Digest(code.Trim());
        int index = record.Codes.FindIndex(v => EqualHash(digest, v));
        if (index < 0) return false;
        record.Codes.RemoveAt(index);
        return true;
    }

    private object SecurityInfo(string uid, Params input)
    {
        var keys = Db.Security.Where(x => x.Value.Public != "" && Db.Visible(uid, x.Key))
            .ToDictionary(x => x.Key, x => x.Value.Public);
        var msg = Db.FindChat(uid, input.Chat)?.Messages.Find(m => m.Id == input.Id && m.Kind == "sealed" && !m.Revoked);
        if (msg != null) keys[msg.From] = Security(msg.From).Public;
        var me = Security(uid);
        return new { keys, otp = me.Otp != "", codes = me.Codes.Count };
    }

    private object SecurityAction(string uid, string action, Params input)
    {
        var handle = Db.User(uid)!.Handle;
        if (uid != input.Actor || !Cloud.Logins.TryGetValue(handle, out var login) || login.Uid != uid ||
            Encoding.UTF8.GetByteCount(input.Password) > 256 || !EqualHash(PasswordHash(input.Password, login.Salt), login.Hash))
            throw new ApiError(400, "请核对当前密码");
        var rec = Security(uid) with { };
        if (rec.Otp != "" && !rec.Verify(input.Code)) throw new ApiError(400, "需要新的动态验证码");
        object result = new { };
        switch (action)
        {
            case "registerKey":
                if (rec.Public != "" || !input.Text.StartsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----", StringComparison.Ordinal) ||
                    Encoding.UTF8.GetByteCount(input.Text) > 4096 || input.Text.Contains("PRIVATE"))
                    throw new ApiError(400, "身份已存在或公钥无效");
                rec.Public = input.Text;
                break;
            case "securitySetup":
                if (rec.Otp != "") throw new ApiError(400, "已启用");
                rec.Pending = Base32Encoding.ToString(RandomNumberGenerator.GetBytes(20));
                rec.Until = NowSeconds + 600;
                result = new { secret = rec.Pending, url = $"otpauth://totp/MyChat:{handle}?issuer=MyChat&secret={rec.Pending}&period=30&digits=6&algorithm=SHA1" };
                break;
            case "setOTP":
                if (rec.Otp != "" || rec.Pending == "" || rec.Until < NowSeconds) throw new ApiError(400, "请重新设置");
                rec.Otp = rec.Pending;
                rec.Pending = "";
                if (!rec.Verify(input.Code)) throw new ApiError(400, "验证码错误");
                goto case "recoveryCodes";
            case "recoveryCodes":
                var codes = Enumerable.Range(0, 6).Select(_ => RandomKey()).ToArray();
                rec.Codes = codes.Select(Digest).ToList();
                result = new { codes };
                break;
            case "disableOTP":
                rec.Otp = rec.Pending = "";
                rec.Last = 0;
                break;
        }
        Db.Security[uid] = rec;
        return result;
    }
}
