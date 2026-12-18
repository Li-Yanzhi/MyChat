using System.Net;
using Microsoft.Data.Sqlite;
using MyChat;

string? data = null, export = null;
bool verify = false;
for (int i = 0; i < args.Length; i++)
{
    string arg = args[i];
    int equals = arg.IndexOf('=');
    string flag = equals < 0 ? arg : arg[..equals];
    string? value = equals < 0 ? null : arg[(equals + 1)..];
    switch (flag)
    {
        case "-data" or "--data" when value != null || i + 1 < args.Length: data = value ?? args[++i]; break;
        case "-export-legacy" or "--export-legacy" when value != null || i + 1 < args.Length: export = value ?? args[++i]; break;
        case "-migrate-check" or "--migrate-check" when LegacyBool(value) is bool result: verify = result; break;
        case "-cloud" or "--cloud" when LegacyBool(value).HasValue: break;
        default:
            Console.Error.WriteLine("用法: mychat -data <目录> [-migrate-check | -export-legacy <新目录>]");
            return 2;
    }
}
if (string.IsNullOrWhiteSpace(data) || export?.Trim() == "")
{
    Console.Error.WriteLine("请使用 -data 指定独立的数据目录，导出时请指定新的目标目录。");
    return 2;
}

static bool? LegacyBool(string? value) => value switch
{
    null or "1" or "t" or "T" or "true" or "TRUE" or "True" => true,
    "0" or "f" or "F" or "false" or "FALSE" or "False" => false,
    _ => null
};

try
{
    var dir = Path.GetFullPath(data);
    bool maintenance = verify || export != null;
    using var storage = new Storage(dir, maintenance);
    if (maintenance)
    {
        storage.Maintain(export);
        return 0;
    }

    var rawPort = Environment.GetEnvironmentVariable("PORT");
    if (!int.TryParse(string.IsNullOrEmpty(rawPort) ? "8080" : rawPort, out int port) || port is < 1 or > 65535)
        throw new InvalidDataException("PORT 端口无效");
    var bindAddress = Environment.GetEnvironmentVariable("MYCHAT_BIND_ALL") switch
    {
        null or "" or "0" => IPAddress.Loopback,
        "1" => IPAddress.Any,
        _ => throw new InvalidDataException("MYCHAT_BIND_ALL 只能设置为 0 或 1")
    };
    var host = Environment.GetEnvironmentVariable("MYCHAT_HOST");
    bool dev = string.IsNullOrEmpty(host);
    if (dev) host = $"127.0.0.1:{port}";
    else if (Uri.CheckHostName(host) == UriHostNameType.Unknown)
        throw new InvalidDataException("MYCHAT_HOST 应只填写域名");

    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.SetMinimumLevel(LogLevel.Warning);
    builder.Logging.AddFilter("MyChat.Operations", LogLevel.Information);
    builder.WebHost.ConfigureKestrel(k =>
    {
        k.Listen(bindAddress, port);
        k.AddServerHeader = false;
        k.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(5);
        k.Limits.KeepAliveTimeout = TimeSpan.FromMinutes(1);
        k.Limits.MaxRequestBodySize = 11 << 20;
    });
    builder.Services.AddHostedService<ChatApp>(services => services.GetRequiredService<ChatApp>());
    builder.Services.AddSingleton(services => new ChatApp(storage, dir, host!, dev,
        services.GetRequiredService<ILoggerFactory>()));
    await using var app = builder.Build();
    var chat = app.Services.GetRequiredService<ChatApp>();
    app.UseWebSockets();
    app.Run(chat.HandleAsync);
    app.Lifetime.ApplicationStarted.Register(() => Console.WriteLine($"MyChat ready {host} {bindAddress}:{port}"));
    await app.RunAsync();
    return 0;
}
catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException
    or SqliteException or System.Text.Json.JsonException)
{
    Console.Error.WriteLine($"MyChat: {error.Message}");
    return 1;
}
