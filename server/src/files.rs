use super::*;
use axum::{
    Json,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Query, Request},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

mod archive;
mod center;
mod office;

const MAX_FILE: u64 = 10 << 20;
const MAX_CHUNK: u64 = 1 << 20;
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static CHUNKS: Mutex<()> = Mutex::new(());
static PREVIEWS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

fn message_files(message: &Value) -> impl Iterator<Item = &str> {
    std::iter::once(message)
        .chain(arr(&message["bundle"]))
        .map(|item| s(item, "file"))
        .filter(|id| !id.is_empty())
}

pub(crate) fn readable<'a>(db: &'a Value, uid: &str, id: &str) -> Option<&'a Value> {
    authorized(db, uid, id, false)
}

// A restricted Moments grant must not turn into a public avatar, message or repost.
pub(crate) fn shareable<'a>(db: &'a Value, uid: &str, id: &str) -> Option<&'a Value> {
    authorized(db, uid, id, true)
}

fn authorized<'a>(db: &'a Value, uid: &str, id: &str, sharing: bool) -> Option<&'a Value> {
    let file = db["files"].get(id)?;
    if uid.is_empty() {
        return None;
    }
    let member = |c: &Value| arr(&c["members"]).iter().any(|m| m == uid);
    let allowed = s(file, "owner") == uid
        || arr(&db["users"]).iter().any(|u| {
            let peer = s(u, "id");
            s(u, "avatar") == id
                && (friends(db, uid, peer)
                    || arr(&db["chats"])
                        .iter()
                        .any(|c| member(c) && arr(&c["members"]).iter().any(|m| m == peer)))
        })
        || arr(&db["posts"]).iter().any(|p| {
            (!sharing || p.get("audience").is_none())
                && arr(&p["files"]).iter().any(|f| f == id)
                && social::published_to(db, uid, p)
        })
        || arr(&db["chats"]).iter().any(|c| {
            member(c)
                && arr(&c["messages"])
                    .iter()
                    .any(|m| m["revoked"] != true && message_files(m).any(|file| file == id))
        });
    allowed.then_some(file)
}

fn safe_name(name: &str) -> String {
    static HIDDEN: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}]").unwrap());
    let leaf = name
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or("");
    let clean = HIDDEN.replace_all(leaf, "");
    match clean.trim() {
        "" | "." | ".." => "附件".into(),
        name => name.chars().take(240).collect(),
    }
}

fn sniff(head: &[u8], hint: &str, name: &str) -> (&'static str, &'static str) {
    let hint = hint
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let audio = hint.starts_with("audio/");
    let voice = audio || name.to_ascii_lowercase().ends_with(".m4a");
    let mp4 = |voice| {
        if voice {
            ("voice", "audio/mp4")
        } else {
            ("video", "video/mp4")
        }
    };
    match head {
        [0xff, 0xd8, 0xff, ..] => return ("image", "image/jpeg"),
        _ if head.starts_with(b"\x89PNG\r\n\x1a\n") => return ("image", "image/png"),
        _ if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") => {
            return ("image", "image/gif");
        }
        _ if head.starts_with(b"BM") => return ("image", "image/bmp"),
        _ if head.starts_with(b"ID3") => return ("voice", "audio/mpeg"),
        [0xff, 0xfb | 0xf3 | 0xf2, ..] => return ("voice", "audio/mpeg"),
        _ if head.starts_with(b"fLaC") => return ("voice", "audio/flac"),
        _ if head.starts_with(b"RIFF") && head.len() >= 12 => {
            if head[8..].starts_with(b"WEBPVP") {
                return ("image", "image/webp");
            }
            if head[8..].starts_with(b"WAVE") {
                return ("voice", "audio/wave");
            }
        }
        _ if head.starts_with(b"FORM") && head.get(8..12) == Some(b"AIFF") => {
            return ("voice", "audio/aiff");
        }
        _ if head.starts_with(b"OggS\0") => {
            return if hint == "video/ogg" {
                ("video", "video/ogg")
            } else {
                ("voice", "audio/ogg")
            };
        }
        [0x1a, 0x45, 0xdf, 0xa3, ..] => {
            return if voice {
                ("voice", "audio/webm")
            } else {
                ("video", "video/webm")
            };
        }
        _ if head.len() >= 12 && &head[4..8] == b"ftyp" => {
            let len = u32::from_be_bytes(head[..4].try_into().unwrap()) as usize;
            // The second word after ftyp is a minor version, not a compatible brand.
            if len <= head.len()
                && len.is_multiple_of(4)
                && (8..len)
                    .step_by(4)
                    .any(|i| i != 12 && &head[i..i + 3] == b"mp4")
            {
                return mp4(voice);
            }
            match &head[8..12] {
                b"M4A " | b"M4B " => return mp4(true),
                b"avif" | b"avis" => return ("image", "image/avif"),
                b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" => return ("image", "image/heic"),
                b"qt  " => return ("video", "video/quicktime"),
                b"isom" | b"mp41" | b"mp42" | b"M4V " => return mp4(audio),
                _ => {}
            }
        }
        _ => {}
    }
    ("file", "application/octet-stream")
}

fn io_error(e: std::io::Error) -> ApiError {
    eprintln!("附件读写失败: {e}");
    err(500, "附件读写失败")
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn directory(root: &Path, folder: &str) -> ApiResult<PathBuf> {
    let path = root.join(folder);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(&path).map_err(io_error)?;
    let meta = path.symlink_metadata().map_err(io_error)?;
    if linked(&meta) || !meta.is_dir() {
        return Err(err(500, "附件目录无效"));
    }
    Ok(path)
}

fn details(file: &Value) -> Value {
    json!({"id":file["id"],"name":file["name"],"size":file["size"],"kind":file["kind"]})
}

struct Upload {
    uid: String,
    session: String,
    id: String,
    name: String,
    hint: String,
}

impl Upload {
    fn completed(&self, app: &App) -> ApiResult<Option<Value>> {
        if !app.valid_session(&self.uid, &self.session) {
            return Err(err(403, "请重新登录"));
        }
        let Some(file) = app.db["files"].get(&self.id) else {
            return Ok(None);
        };
        if s(file, "owner") != self.uid {
            return Err(err(403, "账号或文件请求编号无效"));
        }
        Ok(Some(details(file)))
    }

    fn check_storage(&self, app: &App, size: u64) -> ApiResult<()> {
        let (mut used, mut personal, mut count) = (0, 0, 0);
        for stored in app.db["files"].as_object().unwrap().values() {
            let bytes = stored["size"].as_u64().unwrap_or_default();
            used += bytes;
            if s(stored, "owner") == self.uid {
                personal += bytes;
                count += 1;
            }
        }
        let quota = app.storage_quota(&self.uid);
        if quota > 0 && personal + size > quota as u64 {
            return Err(err(413, "个人存储空间不足，请在文件中心清理附件"));
        }
        if used + size > 350 << 20 || count >= 1000 {
            return Err(err(413, "附件存储空间已满"));
        }
        Ok(())
    }

    fn commit(&self, app: &Shared, stage: &Path, size: u64) -> ApiResult<Value> {
        let mut head = Vec::with_capacity(512);
        let input = File::open(stage).map_err(io_error)?;
        if input.metadata().map_err(io_error)?.len() != size {
            return Err(err(500, "附件损坏"));
        }
        input.take(512).read_to_end(&mut head).map_err(io_error)?;
        let (kind, mime) = sniff(&head, &self.hint, &self.name);
        let file = json!({"id":self.id,"name":self.name,"owner":self.uid,"size":size,"kind":kind,"mime":mime});
        let mut app = app.lock().unwrap();
        if let Some(prior) = self.completed(&app)? {
            return Ok(prior);
        }
        // A parallel upload or quota edit may have consumed space since the last chunk.
        self.check_storage(&app, size)?;
        let path = directory(&app.dir, "files")?.join(&self.id);
        // Publish atomically without replacing a pre-existing file. Caller unlinks the stage.
        fs::hard_link(stage, &path).map_err(io_error)?;
        let result = details(&file);
        app.db["files"][&self.id] = file;
        if let Err(e) = app.save() {
            app.db["files"].as_object_mut().unwrap().remove(&self.id);
            let _ = fs::remove_file(path);
            return Err(e);
        }
        Ok(result)
    }

    fn append(&self, app: &Shared, chunk: &[u8], offset: u64, total: u64) -> ApiResult<Value> {
        let _guard = CHUNKS.lock().unwrap();
        let root = {
            let app = app.lock().unwrap();
            if let Some(prior) = self.completed(&app)? {
                return Ok(prior);
            }
            self.check_storage(&app, total)?;
            app.dir.clone()
        };
        let dir = directory(&root, "pending")?;
        let prefix = format!("{}-", &digest(&self.uid)[..16]);
        let path = dir.join(format!("{prefix}{}", self.id));
        let (mut used, mut personal, mut size) = (0, 0, 0);
        for entry in fs::read_dir(dir).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let meta = entry.metadata().map_err(io_error)?;
            if linked(&meta) || !meta.is_file() {
                return Err(err(500, "无法检查分片"));
            }
            if meta
                .modified()
                .map_err(io_error)?
                .elapsed()
                .unwrap_or_default()
                > Duration::from_secs(86400)
            {
                fs::remove_file(entry.path()).map_err(io_error)?;
                continue;
            }
            used += meta.len();
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                personal += meta.len();
            }
            if entry.path() == path {
                size = meta.len();
            }
        }
        if size > total {
            return Err(err(400, "无效的总长度"));
        }
        if size < total {
            if size != offset {
                return Ok(json!({"offset":size}));
            }
            let len = chunk.len() as u64;
            if used + len > 100 << 20 || personal + len > 20 << 20 {
                return Err(err(413, "分片空间不足"));
            }
            let mut options = OpenOptions::new();
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut output = options
                .create(true)
                .append(true)
                .open(&path)
                .map_err(io_error)?;
            output.write_all(chunk).map_err(io_error)?;
            output.sync_all().map_err(io_error)?;
            size += len;
            if size < total {
                return Ok(json!({"offset":size}));
            }
        }
        let result = self.commit(app, &path, size);
        let _ = fs::remove_file(path);
        result
    }
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return "";
    };
    if values.next().is_some() {
        return "\0";
    }
    first.to_str().unwrap_or("\0")
}

fn decimal(raw: &str) -> Option<u64> {
    raw.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| raw.parse().ok())
        .flatten()
}

pub(crate) async fn upload(
    app: Shared,
    uid: String,
    session: String,
    mut req: Request,
) -> ApiResult<Response> {
    let headers = req.headers();
    let token = header_text(headers, "x-mychat-request");
    if !token.is_empty() && (uid != header_text(headers, "x-mychat-actor") || !nonce(token)) {
        return Err(err(403, "账号或文件请求编号无效"));
    }
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| err(429, "上传繁忙，请稍后重试"))?;
    let form = header_text(headers, "content-type")
        .parse::<mime::Mime>()
        .map_err(|_| err(400, "需要 multipart 文件表单"))?;
    if form.essence_str() != "multipart/form-data"
        || !form
            .get_param("boundary")
            .is_some_and(|b| (1..=128).contains(&b.as_str().len()))
    {
        return Err(err(400, "需要 multipart 文件表单"));
    }
    let keyed = !token.is_empty();
    let id = if keyed {
        format!("f_{}", &digest(&format!("upload/{uid}/{token}"))[..32])
    } else {
        format!("f_{}", key())
    };
    let raw = header_text(headers, "x-upload-total").to_owned();
    let offset = decimal(header_text(headers, "x-upload-offset"));
    DefaultBodyLimit::max(11 << 20).apply(&mut req);
    let mut multipart = Multipart::from_request(req, &())
        .await
        .map_err(|_| err(400, "需要 multipart 文件表单"))?;
    let mut field = multipart
        .next_field()
        .await
        .map_err(|_| err(400, "请选择一个文件"))?
        .filter(|f| f.name() == Some("file") && f.file_name().is_some_and(|n| !n.is_empty()))
        .ok_or_else(|| err(400, "请选择一个文件"))?;
    let upload = Upload {
        uid,
        session,
        id,
        name: safe_name(field.file_name().unwrap()),
        hint: field.content_type().unwrap_or_default().into(),
    };
    let root = {
        let app = app.lock().unwrap();
        if let Some(prior) = upload.completed(&app)? {
            return Ok(Json(prior).into_response());
        }
        app.dir.clone()
    };
    if !raw.is_empty() {
        let total = decimal(&raw)
            .filter(|n| keyed && (1..=MAX_FILE).contains(n))
            .ok_or_else(|| err(400, "无效的总长度"))?;
        let offset = offset
            .filter(|n| *n < total)
            .ok_or_else(|| err(400, "无效的上传位置"))?;
        let mut chunk = Vec::new();
        while let Some(bytes) = field.chunk().await.map_err(|_| err(400, "分片无效"))? {
            if (chunk.len() + bytes.len()) as u64 > MAX_CHUNK.min(total - offset) {
                return Err(err(400, "分片无效"));
            }
            chunk.extend_from_slice(&bytes);
        }
        if chunk.is_empty() {
            return Err(err(400, "分片无效"));
        }
        return Ok(Json(upload.append(&app, &chunk, offset, total)?).into_response());
    }
    let (file, stage) = tempfile::Builder::new()
        .prefix(".upload-")
        .tempfile_in(directory(&root, "files")?)
        .map_err(io_error)?
        .into_parts();
    let mut output = tokio::fs::File::from_std(file);
    let mut size = 0;
    while let Some(bytes) = field
        .chunk()
        .await
        .map_err(|e| err(e.status().as_u16(), "附件上传失败"))?
    {
        size += bytes.len() as u64;
        if size > MAX_FILE {
            return Err(err(413, "单个附件不能超过 10 MB"));
        }
        output.write_all(&bytes).await.map_err(io_error)?;
    }
    output.flush().await.map_err(io_error)?;
    output.sync_all().await.map_err(io_error)?;
    drop(output);
    Ok(Json(upload.commit(&app, &stage, size)?).into_response())
}

fn disposition(name: &str, attachment: bool) -> String {
    use std::fmt::Write;
    let kind = if attachment { "attachment" } else { "inline" };
    let name = safe_name(name);
    let fallback: String = name
        .chars()
        .map(|c| if c.is_ascii() && c != '"' { c } else { '_' })
        .collect();
    let mut value = format!("{kind}; filename=\"{fallback}\"; filename*=UTF-8''");
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            value.push(b as char);
        } else {
            write!(value, "%{b:02X}").unwrap();
        }
    }
    value
}

fn valid_id(id: &str) -> bool {
    id.starts_with("f_")
        && id.len() > 2
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn attachment<'a>(
    app: &'a App,
    uid: &str,
    id: &str,
) -> ApiResult<(&'a Value, PathBuf, fs::Metadata)> {
    let denied = || err(404, "找不到附件或没有访问权限");
    if !valid_id(id) || !user(&app.db, uid).is_some_and(|i| app.db["users"][i]["blocked"] != true) {
        return Err(denied());
    }
    let file = readable(&app.db, uid, id).ok_or_else(denied)?;
    let path = directory(&app.dir, "files")?.join(id);
    let info = path
        .symlink_metadata()
        .map_err(|_| err(404, "附件已丢失"))?;
    if linked(&info) || !info.is_file() {
        return Err(err(404, "附件已丢失"));
    }
    if Some(info.len()) != file["size"].as_u64() {
        return Err(err(500, "附件损坏"));
    }
    Ok((file, path, info))
}

pub async fn batch(app: Shared, uid: String, session: String, p: Value) -> ApiResult<Response> {
    archive::download(app, uid, session, p).await
}

pub(crate) async fn download(
    app: Shared,
    uid: String,
    id: &str,
    mut req: Request,
) -> ApiResult<Response> {
    let (file, path, info) = {
        let app = app.lock().unwrap();
        let (file, path, info) = attachment(&app, &uid, id)?;
        (file.clone(), path, info)
    };
    let Query(query) = Query::<HashMap<String, String>>::try_from_uri(req.uri())
        .map_err(|_| err(400, "请求参数有误"))?;
    let forced = query.get("download").is_some_and(|v| v == "1");
    let preview = !forced && query.get("preview").is_some_and(|v| v == "1");
    if preview {
        let name = s(&file, "name").to_ascii_lowercase();
        let mut input = File::open(&path).map_err(io_error)?;
        if !name.ends_with(".pdf") {
            let slot = PREVIEWS
                .try_acquire()
                .map_err(|_| err(429, "预览繁忙，请稍后重试"))?;
            let text = tokio::task::spawn_blocking(move || {
                let _slot = slot;
                let language = query.get("lang").map_or("zh-CN", String::as_str);
                office::preview(input, &name, language)
            })
            .await
            .map_err(internal)??;
            return Ok(Json(json!({"text":text})).into_response());
        }
        let mut signature = [0; 5];
        if input.read_exact(&mut signature).is_err() || &signature != b"%PDF-" {
            return Err(err(422, "无效的 PDF 文件"));
        }
    }
    let generic = s(&file, "kind") == "file";
    let download = forced || generic && !preview;
    let mime = if preview {
        "application/pdf"
    } else if generic || s(&file, "mime").is_empty() {
        "application/octet-stream"
    } else {
        s(&file, "mime")
    };
    let tag = format!("\"{id}\"");
    let matches = |value: &str| {
        value
            .split(',')
            .map(str::trim)
            .any(|v| v == "*" || v == tag)
    };
    let headers = req.headers_mut();
    let condition = header_text(headers, "if-match");
    let mut response = if !condition.is_empty() && !matches(condition) {
        StatusCode::PRECONDITION_FAILED.into_response()
    } else if matches(&header_text(headers, "if-none-match").replace("W/", "")) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let range = header_text(headers, "if-range");
        if !range.is_empty()
            && range != tag
            && !httpdate::parse_http_date(range).is_ok_and(|date| {
                info.modified()
                    .is_ok_and(|modified| httpdate::HttpDate::from(modified) <= date.into())
            })
        {
            headers.remove(header::RANGE);
        }
        ServeFile::new(path)
            .oneshot(req)
            .await
            .unwrap()
            .into_response()
    };
    let headers = response.headers_mut();
    headers.insert(header::ETAG, tag.parse().unwrap());
    headers.insert(
        header::CONTENT_TYPE,
        mime.parse().map_err(|_| err(500, "附件损坏"))?,
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        disposition(s(&file, "name"), download).parse().unwrap(),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(if preview {
            "default-src 'none'; frame-ancestors 'self'; form-action 'none'"
        } else {
            "default-src 'none'; sandbox"
        }),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_hints_only_disambiguate_recognized_containers() {
        assert_eq!(sniff(b"hello", "image/png", "demo.png").0, "file");
        let head = b"\0\0\0\x14ftypisommp42avc1";
        assert_eq!(sniff(head, "", "demo.m4a").0, "video");
        let head = b"\0\0\0\x14ftypisom\0\0\0\0mp42";
        assert_eq!(sniff(head, "", "demo.m4a").1, "audio/mp4");
    }

    #[test]
    fn names_strip_paths_and_hidden_characters() {
        assert_eq!(safe_name("dir\\sub/ 图\u{202e}\n片.png/"), "图片.png");
        assert_eq!(safe_name("../.."), "附件");
        assert!(disposition("中文.txt", true).ends_with("UTF-8''%E4%B8%AD%E6%96%87.txt"));
    }

    #[test]
    fn revocation_removes_read_access_unless_owned() {
        let mut db = json!({
            "files":{"f_1":{"owner":"a"}},
            "chats":[{"members":["a","b"],"messages":[{"file":"f_1"}]}]
        });
        assert!(readable(&db, "b", "f_1").is_some());
        assert!(readable(&db, "c", "f_1").is_none());
        db["chats"][0]["messages"][0]["revoked"] = json!(true);
        assert!(readable(&db, "b", "f_1").is_none());
        assert!(readable(&db, "a", "f_1").is_some());
    }
}
