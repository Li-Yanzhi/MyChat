using System.Buffers;
using System.Collections;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Microsoft.Data.Sqlite;

namespace MyChat;

internal sealed class Storage : IDisposable
{
    private const string DatabaseName = "mychat.sqlite";
    private const int SnapshotLimit = 32 << 20;
    private const string Schema = """
        CREATE TABLE IF NOT EXISTS app_state (
         id INTEGER PRIMARY KEY CHECK(id=1), document BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attachments (
         id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
         kind TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>=0)
        );
        CREATE TABLE IF NOT EXISTS messages (
         id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, seq INTEGER NOT NULL,
         sender_id TEXT NOT NULL, created_ms INTEGER NOT NULL, file_id TEXT REFERENCES attachments(id),
         payload BLOB NOT NULL, UNIQUE(chat_id,seq)
        );
        CREATE INDEX IF NOT EXISTS messages_sender ON messages(chat_id,sender_id,created_ms);
        """;

    private static readonly JsonSerializerOptions SnapshotJson = new(ChatApp.Json)
    {
        TypeInfoResolver = ChatApp.Json.TypeInfoResolver!.WithAddedModifier(OmitLegacyDefaults)
    };

    // app_state retains the original Go document shape without serializing the separate tables.
    private static readonly JsonSerializerOptions MetadataJson = new(SnapshotJson)
    {
        TypeInfoResolver = SnapshotJson.TypeInfoResolver!.WithAddedModifier(type =>
        {
            if (type.Type == typeof(Database))
                type.Properties.Single(p => p.Name == "files").Get = _ => new Dictionary<string, Upload>();
            if (type.Type == typeof(Chat))
            {
                var messages = type.Properties.Single(p => p.Name == "messages");
                messages.Get = _ => null;
                messages.ShouldSerialize = (_, _) => true;
            }
        })
    };

    private static void OmitLegacyDefaults(JsonTypeInfo type)
    {
        foreach (var property in type.Properties)
        {
            string name = property.Name;
            bool optional =
                type.Type == typeof(Database) && name is "security" or "push" or "readPrivate" or "devices" or "greetings" or "groupLinks" or "pointOrders" ||
                type.Type == typeof(Profile) && name is "region" or "gender" or "handle" or "bio" ||
                type.Type == typeof(Chat) && name is "receipts" or "leader" or "notice" ||
                type.Type == typeof(SecurityRecord) ||
                type.Type == typeof(PointOrder) && name is "eligible" or "claims" or "closed";
            if (optional)
                property.ShouldSerialize = (_, value) => value is not (null or "" or 0L or ICollection { Count: 0 });
        }
    }

    private readonly string dir;
    private readonly FileStream instanceLock;
    private readonly SqliteConnection connection;
    private readonly DirectoryInfo? workspace;
    private readonly string? mirror;
    private readonly Dictionary<string, Upload> files = [];
    private readonly record struct Row(string ChatId, int Position, byte[] Payload);
    private readonly Dictionary<string, Row> rows = [];
    private byte[] saved = [];

    internal Database Db { get; private set; } = new();
    internal Dictionary<string, long> Modified { get; } = [];
    internal bool WritesStopped => connection.State != System.Data.ConnectionState.Open;

    internal Storage(string dir, bool maintenance)
    {
        this.dir = dir = Path.GetFullPath(dir);
        var path = Path.Combine(dir, DatabaseName);
        var marker = path + ".initialized";
        var legacy = Path.Combine(dir, "chat.json");
        if (maintenance && !Exists(path) && !Exists(legacy))
            throw new IOException("未找到数据库或旧版 chat.json");
        PrivateDirectory(dir);
        try
        {
            instanceLock = OpenPrivate(Path.Combine(dir, "server.lock"), FileMode.OpenOrCreate);
        }
        catch (IOException ex)
        {
            throw new IOException("数据目录正在使用", ex);
        }

        try
        {
            PrivateDirectory(Path.Combine(dir, "files"));
            bool initialized = Exists(marker);
            if (Environment.GetEnvironmentVariable("MYCHAT_SNAPSHOT") == "1")
            {
                workspace = Directory.CreateTempSubdirectory("mychat-db-");
                mirror = path;
                if (!maintenance && !initialized && !Exists(mirror) && Exists(legacy))
                    StageMigration(legacy);
                path = Path.Combine(workspace.FullName, DatabaseName);
                if (initialized || Exists(mirror)) CopyPrivate(mirror, path);
            }

            // After cutover, a missing database must never trigger a stale JSON import.
            using (OpenPrivate(path, initialized ? FileMode.Open : FileMode.OpenOrCreate)) { }
            connection = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = path,
                Mode = SqliteOpenMode.ReadWrite,
                ForeignKeys = true,
                DefaultTimeout = 5,
                Pooling = false
            }.ToString());
            connection.Open();
            using (var setup = Command("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;" + Schema))
                setup.ExecuteNonQuery();
            Load(legacy, initialized);
            if (!initialized) ReplaceFile(marker, "1\n"u8.ToArray());
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Dispose()
    {
        try
        {
            connection?.Dispose();
            if (workspace is not null && workspace.Exists) workspace.Delete(true);
        }
        finally
        {
            instanceLock.Dispose();
        }
    }

    private SqliteCommand Command(string sql)
    {
        var command = connection.CreateCommand();
        command.CommandText = sql;
        return command;
    }

    private static T Decode<T>(byte[] data) where T : class
    {
        try
        {
            return JsonSerializer.Deserialize<T>(data, ChatApp.Json)
                ?? throw new InvalidDataException("无法识别聊天数据格式");
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException("读取聊天数据失败", ex);
        }
    }

    private static Database ReadDatabase(byte[] data)
    {
        var db = Decode<Database>(data);
        if (db.Format != 1 || db.Sessions is null || db.Files is null || db.Users is null ||
            db.Users.Any(u => u is null) || !db.Users.Any(u => u.Id == "owner"))
            throw new InvalidDataException("无法识别聊天数据格式");
        foreach (var chat in db.Chats)
        {
            if (chat?.Id is null || chat.Messages.Any(m => m?.Id is null))
                throw new InvalidDataException("消息记录损坏");
            if (chat.Leader == "" && chat.Members.Count > 2) chat.Leader = chat.Members[0];
        }
        return db;
    }

    private void Load(string legacy, bool initialized)
    {
        using var state = Command("SELECT CAST(document AS BLOB) FROM app_state WHERE id=1");
        if (state.ExecuteScalar() is byte[] document)
        {
            Db = ReadDatabase(document);
            ReadRows();
            saved = JsonSerializer.SerializeToUtf8Bytes(Db, SnapshotJson);
            return;
        }
        if (initialized) throw new InvalidDataException("数据库缺少状态记录，拒绝覆盖");
        if (Exists(legacy))
            Db = ReadDatabase(File.ReadAllBytes(legacy));
        else
        {
            Db.Format = 1;
            Db.Users.Add(new Profile { Id = "owner", Name = "我", Avatar = "a1" });
            Db.MakeChat(["owner"], "");
        }
        CheckAttachments(dir, Db);
        Save(0);
    }

    private void ReadRows()
    {
        using (var select = Command("SELECT id,owner_id,name,kind,mime,size FROM attachments"))
        using (var reader = select.ExecuteReader())
        {
            while (reader.Read())
            {
                var f = new Upload
                {
                    Id = reader.GetString(0), Owner = reader.GetString(1), Name = reader.GetString(2),
                    Kind = reader.GetString(3), Mime = reader.GetString(4), Size = reader.GetInt64(5)
                };
                Db.Files[f.Id] = f;
                files[f.Id] = f with { };
            }
        }
        var chats = new Dictionary<string, Chat>();
        foreach (var chat in Db.Chats)
        {
            chat.Messages = [];
            if (!chats.TryAdd(chat.Id, chat)) throw new InvalidDataException("会话编号重复");
        }

        using var messages = Command("SELECT id,chat_id,seq,CAST(payload AS BLOB) FROM messages ORDER BY chat_id,seq");
        using var msg = messages.ExecuteReader();
        while (msg.Read())
        {
            var message = Decode<Message>((byte[])msg[3]);
            if (!chats.TryGetValue(msg.GetString(1), out var chat) ||
                chat.Messages.Count != msg.GetInt64(2) || message.Id != msg.GetString(0))
                throw new InvalidDataException("消息记录损坏");
            chat.Messages.Add(message);
            // Go and .NET may encode identical JSON differently; don't invalidate all deltas on upgrade.
            rows[message.Id] = new(chat.Id, chat.Messages.Count - 1, JsonSerializer.SerializeToUtf8Bytes(message, ChatApp.Json));
        }
    }

    internal void Save(long version)
    {
        try
        {
            byte[] next = JsonSerializer.SerializeToUtf8Bytes(Db, SnapshotJson);
            CheckSnapshotQuota(next);
            Commit(version);
            saved = next;
        }
        catch
        {
            if (saved.Length != 0) Db = ReadDatabase(saved);
            throw;
        }
    }

    private void CheckSnapshotQuota(ReadOnlySpan<byte> snapshot)
    {
        // Go's JSON encoder can use at most six bytes for a single UTF-8 byte.
        if (Db.Cloud is null || snapshot.Length <= SnapshotLimit / 6) return;

        long length = snapshot.Length;
        var reader = new Utf8JsonReader(snapshot);
        while (reader.Read())
        {
            if (reader.TokenType is not (JsonTokenType.String or JsonTokenType.PropertyName)) continue;
            ReadOnlySpan<byte> encoded = reader.ValueSpan;
            if (!reader.ValueIsEscaped)
            {
                length += LegacyStringLength(encoded) - encoded.Length;
                continue;
            }

            byte[] buffer = ArrayPool<byte>.Shared.Rent(encoded.Length);
            try
            {
                int count = reader.CopyString(buffer);
                length += LegacyStringLength(buffer.AsSpan(0, count)) - encoded.Length;
            }
            finally { ArrayPool<byte>.Shared.Return(buffer, clearArray: true); }
        }
        if (length > SnapshotLimit) throw new InvalidDataException("云端存储已满");
    }

    // Match Go's UTF-8 and HTML escaping so the quota still permits a legacy rollback.
    private static int LegacyStringLength(ReadOnlySpan<byte> text)
    {
        int length = text.Length;
        for (int i = 0; i < text.Length; i++)
        {
            length += text[i] switch
            {
                (byte)'"' or (byte)'\\' or (byte)'\b' or (byte)'\f' or (byte)'\n' or (byte)'\r' or (byte)'\t' => 1,
                (byte)'<' or (byte)'>' or (byte)'&' or < 0x20 => 5,
                0xe2 when i + 2 < text.Length && text[i + 1] == 0x80 && text[i + 2] is 0xa8 or 0xa9 => 3,
                _ => 0
            };
        }
        return length;
    }

    private int Execute(SqliteTransaction tx, string sql, params object[] values)
    {
        using var command = Command(sql);
        command.Transaction = tx;
        for (int i = 0; i < values.Length; i++) command.Parameters.AddWithValue($"${i + 1}", values[i]);
        return command.ExecuteNonQuery();
    }

    private void Commit(long version)
    {
        if (WritesStopped)
            throw new IOException("数据库已停止写入");
        using var tx = connection.BeginTransaction();
        foreach (var (id, f) in Db.Files)
        {
            if (files.TryGetValue(id, out var prior))
            {
                if (prior != f) throw new InvalidDataException("附件记录不可修改");
                continue;
            }
            ValidateUpload(id, f);
            Execute(tx, "INSERT INTO attachments(id,owner_id,name,kind,mime,size) VALUES($1,$2,$3,$4,$5,$6)",
                id, f.Owner, f.Name, f.Kind, f.Mime, f.Size);
        }

        const string insert = """
            INSERT INTO messages(id,chat_id,seq,sender_id,created_ms,file_id,payload)
            VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7)
            """;
        const string update = insert + """

            ON CONFLICT(id) DO UPDATE SET file_id=excluded.file_id,payload=excluded.payload
            WHERE messages.chat_id=excluded.chat_id AND messages.seq=excluded.seq
            """;
        var changed = new Dictionary<string, Row>();
        int retained = 0;
        foreach (var chat in Db.Chats)
        {
            for (int pos = 0; pos < chat.Messages.Count; pos++)
            {
                var m = chat.Messages[pos];
                byte[] payload = JsonSerializer.SerializeToUtf8Bytes(m, ChatApp.Json);
                bool existing = rows.TryGetValue(m.Id, out var prior);
                if (existing)
                {
                    if (prior.ChatId != chat.Id || prior.Position != pos)
                        throw new InvalidDataException("消息顺序冲突");
                    retained++;
                    if (payload.AsSpan().SequenceEqual(prior.Payload)) continue;
                }
                if (Execute(tx, existing ? update : insert, m.Id, chat.Id, pos, m.From, m.At, m.File, payload) != 1)
                    throw new InvalidDataException("消息顺序冲突");
                changed[m.Id] = new(chat.Id, pos, payload);
            }
        }
        if (retained != rows.Count) throw new InvalidDataException("消息顺序冲突");
        Execute(tx, "INSERT OR REPLACE INTO app_state(id,document) VALUES(1,$1)",
            JsonSerializer.SerializeToUtf8Bytes(Db, MetadataJson));
        tx.Commit();

        // A local-only commit must not be acknowledged or included in any later snapshot.
        if (mirror is not null)
        {
            try
            {
                using var source = File.Open(connection.DataSource, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                ReplaceFile(mirror, source.CopyTo);
            }
            catch (Exception ex)
            {
                connection.Close();
                throw new IOException("snapshot failure", ex);
            }
        }
        foreach (var (id, row) in changed)
        {
            Modified[id] = version;
            rows[id] = row;
        }
        foreach (var (id, file) in Db.Files)
            if (!files.ContainsKey(id)) files[id] = file with { };
    }

    internal void Maintain(string? destination)
    {
        using var check = Command("PRAGMA integrity_check");
        if (check.ExecuteScalar() as string != "ok") throw new InvalidDataException("数据库完整性校验失败");
        CheckAttachments(dir, Db);
        CheckSnapshotQuota(saved);
        foreach (string prefs in PreferenceFiles(dir, Db))
        {
            try { using var document = ChatApp.ParsePrefs(File.ReadAllBytes(prefs)); }
            catch (JsonException ex) { throw new InvalidDataException($"读取个人设置失败: {Path.GetFileName(prefs)}", ex); }
        }
        Console.WriteLine($"Verified {Db.Chats.Count} chats, {rows.Count} messages, {Db.Files.Count} attachments");
        if (string.IsNullOrEmpty(destination)) return;

        string dest = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destination));
        if (Exists(dest)) throw new IOException("导出目录已存在");
        string parent = Path.GetDirectoryName(dest)!;
        if (!Directory.Exists(parent)) throw new DirectoryNotFoundException(parent);
        string staging = Path.Combine(parent, ".pending-" + Path.GetRandomFileName());
        PrivateDirectory(staging);
        try
        {
            CopyAssets(dir, staging, Db);
            ReplaceFile(Path.Combine(staging, "chat.json"), saved);
            Directory.Move(staging, dest);
        }
        finally
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
        }
    }

    private void StageMigration(string legacy)
    {
        byte[] original = File.ReadAllBytes(legacy);
        var db = ReadDatabase(original);
        if (db.Cloud is null) throw new InvalidDataException("需要云端数据目录");
        CheckAttachments(dir, db);
        string trial = Path.Combine(workspace!.FullName, "trial");
        string restore = Path.Combine(trial, "restore");
        PrivateDirectory(trial);
        try
        {
            CopyAssets(dir, trial, db);
            ReplaceFile(Path.Combine(trial, "chat.json"), original);
            using (var first = new Storage(trial, true)) first.Maintain(null);
            using (var reopened = new Storage(trial, true)) reopened.Maintain(restore);
            var expected = JsonSerializer.SerializeToElement(db, SnapshotJson);
            var actual = JsonElement.Parse(File.ReadAllBytes(Path.Combine(restore, "chat.json")));
            if (!JsonElement.DeepEquals(expected, actual)) throw new InvalidDataException("迁移后数据校验不一致");

            string backup = Path.Combine(dir, "pre-migration-" + Path.GetRandomFileName());
            PrivateDirectory(backup);
            foreach (var prefs in Directory.EnumerateFiles(trial, "prefs-*.json"))
                CopyPrivate(prefs, Path.Combine(backup, Path.GetFileName(prefs)));
            CopyPrivate(Path.Combine(trial, "chat.json"), Path.Combine(backup, "chat.json"));
            ReplaceFile(mirror!, File.ReadAllBytes(Path.Combine(trial, DatabaseName)));
        }
        finally
        {
            Directory.Delete(trial, true);
        }
    }

    private static bool SafeId(string id) =>
        !string.IsNullOrEmpty(id) && id is not ("." or "..") && id.IndexOfAny(['/', '\\', ':', '\0']) < 0;

    private static void ValidateUpload(string id, Upload file)
    {
        if (id != file?.Id || !SafeId(id) || id.Length < 3 || !id.StartsWith("f_", StringComparison.Ordinal))
            throw new InvalidDataException("附件编号错误");
    }

    private static void CheckAttachments(string dir, Database db)
    {
        foreach (var (id, meta) in db.Files)
        {
            ValidateUpload(id, meta);
            var file = new FileInfo(Path.Combine(dir, "files", id));
            if (!file.Exists || (file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
                file.Length != meta.Size)
                throw new InvalidDataException($"附件丢失或长度异常 {id}");
        }
    }

    private static void CopyAssets(string source, string dest, Database db)
    {
        PrivateDirectory(Path.Combine(dest, "files"));
        foreach (var id in db.Files.Keys)
            CopyPrivate(Path.Combine(source, "files", id), Path.Combine(dest, "files", id));
        foreach (string path in PreferenceFiles(source, db))
            CopyPrivate(path, Path.Combine(dest, Path.GetFileName(path)));
    }

    private static IEnumerable<string> PreferenceFiles(string dir, Database db)
    {
        foreach (var user in db.Users)
        {
            if (!SafeId(user.Id)) throw new InvalidDataException("账号编号错误");
            string path = Path.Combine(dir, $"prefs-{user.Id}.json");
            if (Exists(path)) yield return path;
        }
    }

    private static bool Exists(string path)
    {
        try
        {
            _ = File.GetAttributes(path);
            return true;
        }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private const UnixFileMode PrivateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;

    private static void PrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(path);
        else Directory.CreateDirectory(path, PrivateMode | UnixFileMode.UserExecute);
    }

    private static FileStream OpenPrivate(string path, FileMode mode)
    {
        var options = new FileStreamOptions { Mode = mode, Share = FileShare.None, Access = FileAccess.ReadWrite };
        if (!OperatingSystem.IsWindows() && mode != FileMode.Open) options.UnixCreateMode = PrivateMode;
        return new FileStream(path, options);
    }

    private static void CopyPrivate(string source, string dest)
    {
        if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("不支持符号链接");
        using var input = File.OpenRead(source);
        using var output = OpenPrivate(dest, FileMode.CreateNew);
        input.CopyTo(output);
        output.Flush(true);
    }

    internal static void ReplaceFile(string path, byte[] bytes) => ReplaceFile(path, stream => stream.Write(bytes));

    private static void ReplaceFile(string path, Action<Stream> write)
    {
        string pending = Path.Combine(Path.GetDirectoryName(path)!, ".pending-" + Path.GetRandomFileName());
        var output = OpenPrivate(pending, FileMode.CreateNew);
        try
        {
            using (output)
            {
                write(output);
                output.Flush(true);
            }
            File.Move(pending, path, overwrite: true);
        }
        catch
        {
            File.Delete(pending);
            throw;
        }
    }
}
