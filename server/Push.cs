using System.Net;
using System.Security.Cryptography;
using System.Threading.Channels;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using WebPush;

namespace MyChat;

internal sealed partial class ChatApp
{
    private sealed record Notification(string Session, PushDevice Device, PushKeys Keys);
    private readonly Channel<Notification> notifications = Channel.CreateBounded<Notification>(12);

    private static bool ValidPush(PushDevice? device)
    {
        if (device is not { Endpoint.Length: <= 2048, Keys: { Auth.Length: 22, P256dh.Length: 87 } } ||
            !Uri.TryCreate(device.Endpoint, UriKind.Absolute, out var uri) || uri.Scheme != "https" ||
            !uri.IsDefaultPort || uri.UserInfo != "" ||
            !(uri.Host is "fcm.googleapis.com" or "updates.push.services.mozilla.com" or "web.push.apple.com" ||
              uri.Host.EndsWith(".notify.windows.com", StringComparison.Ordinal))) return false;
        try
        {
            byte[] point = WebEncoders.Base64UrlDecode(device.Keys.P256dh);
            if (WebEncoders.Base64UrlDecode(device.Keys.Auth).Length != 16 || point.Length != 65 || point[0] != 4)
                return false;
            using var key = ECDiffieHellman.Create(new ECParameters
            {
                Curve = ECCurve.NamedCurves.nistP256, Q = new ECPoint { X = point[1..33], Y = point[33..] }
            });
            return true;
        }
        catch (Exception ex) when (ex is FormatException or CryptographicException) { return false; }
    }

    private object PushConfig(string action, string session, Params input)
    {
        if (action == "subscribe" && !ValidPush(input.Subscription))
            throw new ApiError(400, "当前浏览器的推送服务暂不支持");
        bool create = Db.Vapid == null;
        if (Db.Vapid == null)
        {
            var keys = VapidHelper.GenerateVapidKeys();
            Db.Vapid = new PushKeys(keys.PrivateKey, keys.PublicKey);
        }
        if (action == "subscribe")
        {
            var device = input.Subscription!;
            foreach (var (id, other) in Db.Push)
                if (other.Endpoint == device.Endpoint) Db.Push.Remove(id);
            Db.Push[session] = device;
        }
        else if (action == "unsubscribe") Db.Push.Remove(session);
        if (create || action != "pushConfig") Save();
        return new { @public = Db.Vapid.Public, enabled = Db.Push.ContainsKey(session) };
    }

    private void NotifyMembers(string uid, Chat chat)
    {
        if (Db.Vapid == null) return;
        foreach (var (session, device) in Db.Push)
        {
            if (!Db.Sessions.TryGetValue(session, out var target) || target == uid ||
                !chat.Members.Contains(target) || !ValidSession(target, session)) continue;
            if (!notifications.Writer.TryWrite(new Notification(session, device, Db.Vapid)))
            {
                log.LogWarning("推送队列已满");
                break;
            }
        }
    }

    private async Task SendNotificationsAsync(CancellationToken token)
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(10) };
        using var client = new WebPushClient(http);
        await Parallel.ForEachAsync(notifications.Reader.ReadAllAsync(token),
            new ParallelOptions { MaxDegreeOfParallelism = 12, CancellationToken = token }, async (item, ct) =>
        {
            var (session, device, keys) = item;
            if (!ValidPush(device))
            {
                log.LogWarning("推送订阅无效");
                return;
            }
            try
            {
                var subscription = new PushSubscription(device.Endpoint, device.Keys.P256dh, device.Keys.Auth);
                using var request = client.GenerateRequestDetails(subscription, "MyChat", new Dictionary<string, object>
                {
                    ["vapidDetails"] = new VapidDetails("https://" + host, keys.Public, keys.Private), ["TTL"] = 3600
                });
                using var response = await http.SendAsync(request, ct);
                if (response.StatusCode is HttpStatusCode.Gone or HttpStatusCode.NotFound)
                {
                    lock (Gate)
                    {
                        if (Db.Push.GetValueOrDefault(session) == device)
                        {
                            Db.Push.Remove(session);
                            Save();
                        }
                    }
                }
                else if (!response.IsSuccessStatusCode) log.LogWarning("推送服务返回 {Status}", response.StatusCode);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or WebPushException
                or CryptographicException or ArgumentException or FormatException or IOException or SqliteException
                or UnauthorizedAccessException or InvalidDataException)
            {
                log.LogWarning("推送失败: {Reason}", ex.GetType().Name);
            }
        });
    }
}
