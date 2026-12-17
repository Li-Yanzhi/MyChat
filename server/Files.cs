using System.Buffers.Binary;
using System.Globalization;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;

namespace MyChat;

internal sealed partial class ChatApp
{
    private const int MaxUploadBytes = 10 << 20;
    private const int MaxChunkBytes = 1 << 20;
    private readonly SemaphoreSlim uploadSlots = new(4, 4);
    private readonly object chunkGate = new();

    internal Upload? Readable(string uid, string id)
    {
        if (uid.Length == 0 || !Db.Files.TryGetValue(id, out var file)) return null;
        if (file.Owner == uid ||
            Db.Users.Any(u => u.Avatar == id && Db.Visible(uid, u.Id)) ||
            Db.Posts.Any(p => p.Files.Contains(id) && Db.Friends(uid, p.From)) ||
            Db.Chats.Any(c => c.Members.Contains(uid) && c.Messages.Any(m => m.File == id && !m.Revoked)))
            return file;
        return null;
    }

    private static string SafeName(string name)
    {
        name = name.Replace('\\', '/').TrimEnd('/');
        var clean = new StringBuilder();
        foreach (var rune in name[(name.LastIndexOf('/') + 1)..].EnumerateRunes())
            if (Rune.GetUnicodeCategory(rune) is not (UnicodeCategory.Control or UnicodeCategory.Format))
                clean.Append(rune);
        name = clean.ToString().Trim();
        return name is "" or "." or ".." ? "附件" : string.Concat(name.EnumerateRunes().Take(240));
    }

    // Only use the supplied MIME type or extension to distinguish tracks in a recognized container.
    private static (string Kind, string Mime) SniffMedia(ReadOnlySpan<byte> head, string? contentType, string name)
    {
        if (head is [0xff, 0xd8, 0xff, ..]) return ("image", "image/jpeg");
        if (head is [0x89, ..] && head[1..].StartsWith("PNG\r\n\u001a\n"u8)) return ("image", "image/png");
        if (head.StartsWith("GIF87a"u8) || head.StartsWith("GIF89a"u8)) return ("image", "image/gif");
        if (head.StartsWith("BM"u8)) return ("image", "image/bmp");
        if (head.StartsWith("ID3"u8)) return ("voice", "audio/mpeg");
        if (head.Length >= 12 && head.StartsWith("RIFF"u8))
        {
            if (head[8..].StartsWith("WEBPVP"u8)) return ("image", "image/webp");
            if (head[8..].StartsWith("WAVE"u8)) return ("voice", "audio/wave");
        }
        if (head.Length >= 12 && head.StartsWith("FORM"u8) && head[8..].StartsWith("AIFF"u8))
            return ("voice", "audio/aiff");

        var hint = MediaTypeHeaderValue.TryParse(contentType, out var media)
            ? media.MediaType.ToString().ToLowerInvariant() : "";
        if (head.StartsWith("OggS\0"u8))
            return hint == "video/ogg" ? ("video", "video/ogg") : ("voice", "audio/ogg");
        bool audio = hint.StartsWith("audio/", StringComparison.Ordinal);
        bool voice = audio || name.EndsWith(".m4a", StringComparison.OrdinalIgnoreCase);
        if (head is [0x1a, 0x45, 0xdf, 0xa3, ..])
            return voice ? ("voice", "audio/webm") : ("video", "video/webm");
        if (head.Length >= 12 && head.Slice(4, 4).SequenceEqual("ftyp"u8))
        {
            // Check the major and compatible brands, skipping the minor version at byte 12.
            uint length = BinaryPrimitives.ReadUInt32BigEndian(head);
            if (length <= head.Length && length % 4 == 0)
                for (int i = 8; i < length; i += 4)
                    if (i != 12 && head.Slice(i, 3).SequenceEqual("mp4"u8))
                        return voice ? ("voice", "audio/mp4") : ("video", "video/mp4");
            switch (Encoding.ASCII.GetString(head.Slice(8, 4)))
            {
                case "M4A " or "M4B ": return ("voice", "audio/mp4");
                case "avif" or "avis": return ("image", "image/avif");
                case "heic" or "heix" or "hevc" or "hevx" or "mif1": return ("image", "image/heic");
                case "qt  ": return ("video", "video/quicktime");
                case "isom" or "mp41" or "mp42" or "M4V ":
                    return audio ? ("voice", "audio/mp4") : ("video", "video/mp4");
            }
        }
        return ("file", "application/octet-stream");
    }

    private string UploadDirectory(string folder)
    {
        string path = Path.Combine(DataDir, folder);
        var dir = OperatingSystem.IsWindows() ? Directory.CreateDirectory(path) :
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        if (dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException("附件目录无效");
        return path;
    }

    private static FileStream OpenUpload(string path, FileMode mode)
    {
        var options = new FileStreamOptions { Mode = mode, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return new FileStream(path, options);
    }

    private static object UploadDetails(Upload file) => new { id = file.Id, name = file.Name, size = file.Size, kind = file.Kind };

    // Caller holds Gate. Both whole-file and chunk retries can race another request's commit.
    private Upload? CompletedUpload(string uid, string session, string id)
    {
        if (!ValidSession(uid, session)) throw new ApiError(403, "请重新登录");
        if (!Db.Files.TryGetValue(id, out var prior)) return null;
        if (prior.Owner != uid) throw new ApiError(403, "账号或文件请求编号无效");
        return prior;
    }

    internal async Task UploadAsync(HttpContext context, string uid, string session)
    {
        var headers = context.Request.Headers;
        string key = headers["X-MyChat-Request"].ToString();
        if (key.Length != 0 && (uid != headers["X-MyChat-Actor"].ToString() || !ValidNonce(key)))
            throw new ApiError(403, "账号或文件请求编号无效");
        if (!uploadSlots.Wait(0)) throw new ApiError(429, "上传繁忙，请稍后重试");
        object result;
        try
        {
            result = await ReceiveUploadAsync(context, uid, session, key);
        }
        finally
        {
            uploadSlots.Release();
        }
        await context.Response.WriteAsJsonAsync(result, context.RequestAborted);
    }

    private async Task<object> ReceiveUploadAsync(HttpContext context, string uid, string session, string key)
    {
        var request = context.Request;
        var cancel = context.RequestAborted;
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var type) ||
            !type.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase) ||
            HeaderUtilities.RemoveQuotes(type.Boundary).Value is not { Length: > 0 and <= 128 } boundary)
            throw new ApiError(400, "需要 multipart 文件表单");
        FileMultipartSection? part;
        try
        {
            var reader = new MultipartReader(boundary, request.Body);
            part = (await reader.ReadNextSectionAsync(cancel))?.AsFileSection();
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException and not BadHttpRequestException)
        {
            throw new ApiError(400, "请选择一个文件");
        }
        if (part is null || part.Name != "file" || part.FileName.Length == 0)
            throw new ApiError(400, "请选择一个文件");

        string id = "f_" + (key.Length == 0 ? RandomKey() : Digest($"upload/{uid}/{key}")[..32]);
        lock (Gate)
        {
            if (CompletedUpload(uid, session, id) is { } prior) return UploadDetails(prior);
        }
        var file = new Upload { Id = id, Owner = uid, Name = SafeName(part.FileName) };
        string? hint = part.Section.ContentType;
        var body = part.Section.Body;
        string raw = request.Headers["X-Upload-Total"].ToString();
        if (raw.Length != 0)
        {
            if (key.Length == 0 || !long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out long total)
                || total is <= 0 or > MaxUploadBytes)
                throw new ApiError(400, "无效的总长度");
            if (!long.TryParse(request.Headers["X-Upload-Offset"].ToString(), NumberStyles.None,
                    CultureInfo.InvariantCulture, out long offset) || offset < 0 || offset >= total)
                throw new ApiError(400, "无效的上传位置");
            var chunk = new byte[MaxChunkBytes + 1];
            int count;
            try
            {
                count = await body.ReadAtLeastAsync(chunk, chunk.Length, throwOnEndOfStream: false, cancel);
            }
            catch (Exception ex) when (ex is InvalidDataException or IOException and not BadHttpRequestException)
            {
                throw new ApiError(400, "分片无效");
            }
            if (count is 0 or > MaxChunkBytes || count + offset > total)
                throw new ApiError(400, "分片无效");
            // Never wait for the network while serializing changes to pending files.
            lock (chunkGate)
                return AppendChunk(file, session, hint, chunk.AsSpan(0, count), offset, total);
        }

        string stage = Path.Combine(UploadDirectory("files"), ".upload-" + RandomKey());
        var output = OpenUpload(stage, FileMode.CreateNew);
        try
        {
            using (output)
            {
                var buffer = new byte[65536];
                int count;
                while ((count = await body.ReadAsync(buffer, cancel)) != 0)
                {
                    file.Size += count;
                    if (file.Size > MaxUploadBytes) throw new ApiError(413, "单个附件不能超过 10 MB");
                    await output.WriteAsync(buffer.AsMemory(0, count), cancel);
                }
                output.Flush(flushToDisk: true);
            }
            return CommitUpload(file, stage, session, hint);
        }
        finally
        {
            File.Delete(stage);
        }
    }

    private object AppendChunk(Upload file, string session, string? hint, ReadOnlySpan<byte> chunk, long offset, long total)
    {
        lock (Gate)
        {
            if (CompletedUpload(file.Owner, session, file.Id) is { } prior) return UploadDetails(prior);
        }
        string dir = UploadDirectory("pending");
        string prefix = Digest(file.Owner)[..16] + "-";
        string pending = prefix + file.Id;
        string path = Path.Combine(dir, pending);
        long used = 0, personal = 0, size = 0;
        var cutoff = DateTime.UtcNow.AddDays(-1);
        foreach (var entry in new DirectoryInfo(dir).EnumerateFiles())
        {
            if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new ApiError(500, "无法检查分片");
            if (entry.LastWriteTimeUtc < cutoff)
            {
                entry.Delete();
                continue;
            }
            used += entry.Length;
            if (entry.Name.StartsWith(prefix, StringComparison.Ordinal)) personal += entry.Length;
            if (entry.Name == pending) size = entry.Length;
        }
        if (size > total) throw new ApiError(400, "无效的总长度");
        if (size < total)
        {
            if (size != offset) return new { offset = size };
            if (used + chunk.Length > 100 << 20 || personal + chunk.Length > 20 << 20)
                throw new ApiError(413, "分片空间不足");
            using var stream = OpenUpload(path, FileMode.Append);
            stream.Write(chunk);
            stream.Flush(flushToDisk: true);
            size += chunk.Length;
            if (size < total) return new { offset = size };
        }
        file.Size = size;
        try
        {
            return CommitUpload(file, path, session, hint);
        }
        finally
        {
            File.Delete(path);
        }
    }

    private object CommitUpload(Upload file, string stage, string session, string? hint)
    {
        Span<byte> head = stackalloc byte[512];
        using (var input = File.OpenRead(stage))
        {
            if (input.Length != file.Size) throw new ApiError(500, "附件损坏");
            int n = input.ReadAtLeast(head, head.Length, throwOnEndOfStream: false);
            (file.Kind, file.Mime) = SniffMedia(head[..n], hint, file.Name);
        }
        string path = Path.Combine(UploadDirectory("files"), file.Id);
        lock (Gate)
        {
            if (CompletedUpload(file.Owner, session, file.Id) is { } prior) return UploadDetails(prior);
            long used = 0, personal = 0;
            int count = 0;
            foreach (var stored in Db.Files.Values)
            {
                used += stored.Size;
                if (stored.Owner != file.Owner) continue;
                personal += stored.Size;
                count++;
            }
            if (used + file.Size > 350 << 20 || personal + file.Size > 50 << 20 || count >= 1000)
                throw new ApiError(413, "附件存储空间已满");
            File.Move(stage, path);
            try
            {
                Db.Files.Add(file.Id, file);
                Save();
            }
            catch
            {
                File.Delete(path);
                throw;
            }
        }
        return UploadDetails(file);
    }

    internal async Task DownloadAsync(HttpContext context, string uid, string id)
    {
        Upload file;
        lock (Gate)
        {
            if (Db.User(uid) is not { Blocked: false } || Readable(uid, id) is not { } readable ||
                !id.StartsWith("f_", StringComparison.Ordinal) ||
                !id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
                throw new ApiError(404, "找不到附件或没有访问权限");
            file = readable;
        }
        var info = new FileInfo(Path.Combine(UploadDirectory("files"), id));
        if (!info.Exists || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new ApiError(404, "附件已丢失");
        await using var input = info.OpenRead();
        if (input.Length != file.Size) throw new ApiError(500, "附件损坏");
        bool download = file.Kind == "file" || context.Request.Query["download"] == "1";
        var disposition = new ContentDispositionHeaderValue(download ? "attachment" : "inline");
        disposition.SetHttpFileName(SafeName(file.Name));
        var headers = context.Response.Headers;
        headers.ContentDisposition = disposition.ToString();
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.XContentTypeOptions = "nosniff";
        string mime = file.Kind == "file" || file.Mime.Length == 0 ? "application/octet-stream" : file.Mime;
        await Results.File(input, mime, lastModified: info.LastWriteTimeUtc,
            entityTag: new EntityTagHeaderValue($"\"{id}\""), enableRangeProcessing: true).ExecuteAsync(context);
    }
}
