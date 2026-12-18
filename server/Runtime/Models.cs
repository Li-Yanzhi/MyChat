using System.Text.Json;
using System.Text.Json.Serialization;

namespace MyChat;

internal sealed record Profile
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Handle { get; set; } = "";
    public string Avatar { get; set; } = "";
    public string Bio { get; set; } = "";
    public string Region { get; set; } = "";
    public string Gender { get; set; } = "";
    public bool Online { get; set; }
    public bool Callable { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Blocked { get; set; }
}

internal sealed record Receipt(int Delivered, int Read);
internal sealed record Acknowledgement(string Chat, int Delivered, int Read);

internal sealed record Chat
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Leader { get; set; } = "";
    public string Notice { get; set; } = "";
    public Dictionary<string, Receipt> Receipts { get; set; } = [];
    // Older snapshots use null for dissolved groups and separately stored messages.
    public List<string> Members { get; set => field = value ?? []; } = [];
    public List<Message> Messages { get; set => field = value ?? []; } = [];
    public int? DeltaCount { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public int Meeting { get; set; }
}

internal sealed class Message
{
    public string Id { get; set; } = "";
    public string From { get; set; } = "";
    public long At { get; set; }
    public string Text { get; set; } = "";
    public string Kind { get; set; } = "";
    public string File { get; set; } = "";
    public string Name { get; set; } = "";
    public string Reply { get; set; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public long Size { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Revoked { get; set; }
    public List<string> Mentions { get; set; } = [];
    public Dictionary<string, string> Reactions { get; set; } = [];
    public GroupPoll? Poll { get; set; }
}

internal sealed class Post
{
    public string Id { get; set; } = "";
    public string From { get; set; } = "";
    public long At { get; set; }
    public string Text { get; set; } = "";
    public List<string> Files { get; set => field = value ?? []; } = [];
    public List<string> Likes { get; set => field = value ?? []; } = [];
    public List<Comment> Comments { get; set => field = value ?? []; } = [];
}

internal sealed class Comment
{
    public string From { get; set; } = "";
    public long At { get; set; }
    public string Text { get; set; } = "";
}

internal sealed record Upload
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Kind { get; set; } = "";
    public long Size { get; set; }
    public string Owner { get; set; } = "";
    public string Mime { get; set; } = "";
}

// Account metadata used Go's default (capitalized) field names.
internal sealed record LoginRecord(
    [property: JsonPropertyName("UID")] string Uid,
    [property: JsonPropertyName("Salt")] string Salt,
    [property: JsonPropertyName("Hash")] string Hash);

internal sealed class Accounts
{
    [JsonPropertyName("Logins")]
    public Dictionary<string, LoginRecord> Logins { get; set => field = value ?? []; } = [];
    [JsonPropertyName("Expires")]
    public Dictionary<string, long> Expires { get; set => field = value ?? []; } = [];
    [JsonPropertyName("Pending")]
    public Dictionary<string, List<string>> Pending { get; set => field = value ?? []; } = [];
    [JsonPropertyName("Contacts")]
    public Dictionary<string, List<string>> Contacts { get; set => field = value ?? []; } = [];
}

internal sealed record DeviceInfo(string Name, long Created);
internal sealed record PushKeys(
    [property: JsonPropertyName("Private")] string Private,
    [property: JsonPropertyName("Public")] string Public);
internal sealed record PushDevice(string Endpoint, SubscriptionKeys Keys);
internal sealed record SubscriptionKeys(string Auth, string P256dh);

internal sealed class Database
{
    [JsonRequired] public int Format { get; set; }
    [JsonRequired] public List<Profile> Users { get; set; } = [];
    [JsonRequired] public Dictionary<string, string> Sessions { get; set; } = [];
    [JsonRequired] public Dictionary<string, Upload> Files { get; set; } = [];
    public List<Chat> Chats { get; set => field = value ?? []; } = [];
    public List<Post> Posts { get; set => field = value ?? []; } = [];
    public Accounts? Cloud { get; set; }
    public Dictionary<string, SecurityRecord> Security { get; set; } = [];
    public Dictionary<string, PushDevice> Push { get; set; } = [];
    public PushKeys? Vapid { get; set; }
    public Dictionary<string, bool> ReadPrivate { get; set; } = [];
    public Dictionary<string, DeviceInfo> Devices { get; set; } = [];
    public Dictionary<string, string> Greetings { get; set; } = [];
    public Dictionary<string, GroupInvite> GroupLinks { get; set; } = [];
    [JsonPropertyName("pointOrders")]
    public Dictionary<string, PointOrder> Orders { get; set; } = [];

    public Profile? User(string id) => Users.Find(u => u.Id == id);
    public Chat? FindChat(string uid, string id) => Chats.Find(c => c.Id == id && c.Members.Contains(uid));
    public bool Friends(string uid, string peer) =>
        uid == peer || Cloud?.Contacts.GetValueOrDefault(uid)?.Contains(peer) == true;
    public bool Visible(string uid, string peer) => Friends(uid, peer) ||
        Chats.Any(c => c.Members.Contains(uid) && c.Members.Contains(peer));

    public string MakeChat(List<string> members, string name)
    {
        if (members.Count <= 2)
        {
            var existing = Chats.Find(c => c.Leader == "" && c.Members.Count == members.Count &&
                members.All(c.Members.Contains));
            if (existing != null) return existing.Id;
        }
        var chat = new Chat
        {
            Id = "c_" + ChatApp.RandomKey(), Members = members,
            Leader = members.Count > 2 ? members[0] : "", Name = members.Count > 2 ? name : ""
        };
        Chats.Add(chat);
        return chat.Id;
    }
}

internal sealed class Params
{
    public string Handle { get; init; } = "";
    public string Password { get; init; } = "";
    public string Code { get; init; } = "";
    public string Recovery { get; init; } = "";
    public string Actor { get; init; } = "";
    public string Id { get; init; } = "";
    public string? Name { get; init; }
    public bool? Enabled { get; init; }
    public string Avatar { get; init; } = "";
    public string Bio { get; init; } = "";
    public string Region { get; init; } = "";
    public string Gender { get; init; } = "";
    public string Chat { get; init; } = "";
    public string Text { get; init; } = "";
    public string Kind { get; init; } = "";
    public string Reply { get; init; } = "";
    public string File { get; init; } = "";
    public int Amount { get; init; }
    public int Count { get; init; }
    public List<string> Members { get; init; } = [];
    public List<string> Add { get; init; } = [];
    public List<string> Files { get; init; } = [];
    public List<string> Audience { get; init; } = [];
    public List<string> Options { get; init; } = [];
    public List<string> Ids { get; init; } = [];
    public List<Acknowledgement> Acks { get; init; } = [];
    public PushDevice? Subscription { get; init; }
    public string To { get; init; } = "";
    public string Call { get; init; } = "";
    public string Type { get; init; } = "";
    public JsonElement Data { get; init; }
}
