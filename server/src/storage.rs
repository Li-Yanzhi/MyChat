use super::*;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::{Builder, TempDir};

const DATABASE: &str = "mychat.sqlite";
const LIMIT: usize = 32 << 20;
const SCHEMA: &str = "
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=DELETE;
    PRAGMA synchronous=FULL;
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
    CREATE INDEX IF NOT EXISTS messages_sender ON messages(chat_id,sender_id,created_ms);";

struct Row {
    chat: String,
    position: usize,
    payload: Vec<u8>,
}

pub(crate) struct Storage {
    pub db: Value,
    pub modified: HashMap<String, i64>,
    pub dir: PathBuf,
    pub writes_stopped: bool,
    files: HashMap<String, Value>,
    rows: HashMap<String, Row>,
    saved: Vec<u8>,
    // Drop the connection before removing the workspace and releasing the lock.
    connection: Connection,
    workspace: Option<TempDir>,
    _lock: File,
}

impl Storage {
    pub fn open(dir: PathBuf, maintenance: bool) -> Result<Self> {
        let snapshot = std::env::var("MYCHAT_SNAPSHOT").as_deref() == Ok("1");
        Self::open_inner(std::path::absolute(dir)?, maintenance, snapshot)
    }

    fn open_inner(dir: PathBuf, maintenance: bool, snapshot: bool) -> Result<Self> {
        let mirror = dir.join(DATABASE);
        let marker = dir.join("mychat.sqlite.initialized");
        let legacy = dir.join("chat.json");
        ensure!(
            !maintenance || mirror.try_exists()? || legacy.try_exists()?,
            "未找到数据库或旧版 chat.json"
        );
        private_directory(&dir)?;
        let lock = private_file(&dir.join("server.lock"), true)?;
        lock.try_lock().context("数据目录正在使用")?;
        private_directory(&dir.join("files"))?;
        let initialized = marker.try_exists()?;
        let workspace = if snapshot {
            let work = private_temp(&std::env::temp_dir(), "mychat-db-")?;
            if !maintenance && !initialized && !mirror.try_exists()? && legacy.try_exists()? {
                stage_migration(&dir, work.path(), &legacy)?;
            }
            if initialized || mirror.try_exists()? {
                copy_private(&mirror, &work.path().join(DATABASE))?;
            }
            Some(work)
        } else {
            None
        };
        let path = workspace
            .as_ref()
            .map_or(&*dir, |w| w.path())
            .join(DATABASE);
        // Never recreate a lost database from stale chat.json after cutover.
        drop(private_file(&path, !initialized)?);
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        connection.execute_batch(SCHEMA)?;
        let document: Option<Vec<u8>> = connection
            .query_row(
                "SELECT CAST(document AS BLOB) FROM app_state WHERE id=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let mut storage = Self {
            dir,
            db: Value::Null,
            modified: HashMap::new(),
            writes_stopped: false,
            files: HashMap::new(),
            rows: HashMap::new(),
            saved: vec![],
            connection,
            workspace,
            _lock: lock,
        };
        if let Some(bytes) = document {
            storage.db = read_database(&bytes)?;
            storage.read_rows()?;
            storage.saved = serde_json::to_vec(&snapshot_document(&storage.db))?;
        } else {
            ensure!(!initialized, "数据库缺少状态记录，拒绝覆盖");
            storage.db = if legacy.try_exists()? {
                read_database(&fs::read(legacy)?)?
            } else {
                normalize(json!({
                    "format":1, "sessions":{}, "files":{},
                    "users":[{"id":"owner","name":"我","avatar":"a1"}],
                    "chats":[{"id":format!("c_{}",key()),"members":["owner"]}]
                }))?
            };
            check_attachments(&storage.dir, &storage.db)?;
            storage.save(0)?;
        }
        if !initialized {
            replace_file(&marker, b"1\n")?;
        }
        Ok(storage)
    }

    fn read_rows(&mut self) -> Result<()> {
        let mut select = self
            .connection
            .prepare("SELECT id,owner_id,name,kind,mime,size FROM attachments")?;
        let mut files = select.query([])?;
        while let Some(row) = files.next()? {
            let id: String = row.get(0)?;
            let file = json!({
                "id":id,"owner":row.get::<_,String>(1)?,"name":row.get::<_,String>(2)?,
                "kind":row.get::<_,String>(3)?,"mime":row.get::<_,String>(4)?,"size":row.get::<_,i64>(5)?
            });
            self.db["files"][&id] = file.clone();
            self.files.insert(id, file);
        }
        let mut chats = HashMap::new();
        for chat in self.db["chats"].as_array_mut().unwrap() {
            let id = chat["id"].as_str().unwrap().to_owned();
            chat["messages"] = json!([]);
            ensure!(
                chats
                    .insert(id, chat["messages"].as_array_mut().unwrap())
                    .is_none(),
                "会话编号重复"
            );
        }
        let mut select = self.connection.prepare(
            "SELECT id,chat_id,seq,CAST(payload AS BLOB) FROM messages ORDER BY chat_id,seq",
        )?;
        let mut rows = select.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let chat: String = row.get(1)?;
            let position: usize = row.get(2)?;
            let messages = chats.get_mut(&chat).context("消息记录损坏")?;
            let mut message: Value =
                serde_json::from_slice(row.get_ref(3)?.as_blob()?).context("读取聊天数据失败")?;
            ensure!(
                messages.len() == position && message["id"] == id,
                "消息记录损坏"
            );
            normalize_message(&mut message)?;
            // Compare canonical payloads, not the previous serializer's byte encoding.
            let mut compact = message.clone();
            compact_message(&mut compact);
            let payload = serde_json::to_vec(&compact)?;
            self.rows.insert(
                id,
                Row {
                    chat,
                    position,
                    payload,
                },
            );
            messages.push(message);
        }
        Ok(())
    }

    pub fn save(&mut self, version: i64) -> Result<()> {
        let result = self.commit(version);
        if result.is_err() && !self.saved.is_empty() {
            self.db = read_database(&self.saved)?;
        }
        result
    }

    fn commit(&mut self, version: i64) -> Result<()> {
        ensure!(!self.writes_stopped, "数据库已停止写入");
        let mut document = snapshot_document(&self.db);
        let next = serde_json::to_vec(&document)?;
        check_quota(&self.db, &next)?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let files = self.db["files"].as_object().context("附件记录损坏")?;
        for (id, file) in files {
            if let Some(prior) = self.files.get(id) {
                ensure!(prior == file, "附件记录不可修改");
                continue;
            }
            validate_upload(id, file)?;
            tx.execute(
                "INSERT INTO attachments(id,owner_id,name,kind,mime,size) VALUES(?,?,?,?,?,?)",
                params![
                    id,
                    file["owner"].as_str(),
                    file["name"].as_str(),
                    file["kind"].as_str(),
                    file["mime"].as_str(),
                    file["size"].as_i64()
                ],
            )?;
        }
        document["files"] = json!({});
        let mut changed = HashMap::new();
        let mut retained = 0;
        {
            let insert = "INSERT INTO messages(id,chat_id,seq,sender_id,created_ms,file_id,payload)
                          VALUES(?,?,?,?,?,NULLIF(?,''),?)";
            let mut update = tx.prepare(&format!(
                "{insert}
                ON CONFLICT(id) DO UPDATE SET file_id=excluded.file_id,payload=excluded.payload
                WHERE messages.chat_id=excluded.chat_id AND messages.seq=excluded.seq"
            ))?;
            let mut insert = tx.prepare(insert)?;
            for chat in document["chats"].as_array_mut().context("会话记录损坏")? {
                let chat_id = chat["id"].as_str().context("会话记录损坏")?;
                for (position, msg) in chat["messages"]
                    .as_array()
                    .context("消息记录损坏")?
                    .iter()
                    .enumerate()
                {
                    let id = msg["id"].as_str().context("消息记录损坏")?;
                    let payload = serde_json::to_vec(msg)?;
                    let stmt = if let Some(prior) = self.rows.get(id) {
                        ensure!(
                            prior.chat == chat_id && prior.position == position,
                            "消息顺序冲突"
                        );
                        retained += 1;
                        if payload == prior.payload {
                            continue;
                        }
                        &mut update
                    } else {
                        &mut insert
                    };
                    let count = stmt.execute(params![
                        id,
                        chat_id,
                        position,
                        msg["from"].as_str(),
                        msg["at"].as_i64(),
                        msg["file"].as_str(),
                        payload
                    ])?;
                    ensure!(count == 1, "消息顺序冲突");
                    changed.insert(
                        id.to_owned(),
                        Row {
                            chat: chat_id.to_owned(),
                            position,
                            payload,
                        },
                    );
                }
                chat["messages"] = Value::Null;
            }
        }
        ensure!(retained == self.rows.len(), "消息顺序冲突");
        for id in self.files.keys().filter(|id| !files.contains_key(*id)) {
            tx.execute("DELETE FROM attachments WHERE id=?", [id])?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO app_state(id,document) VALUES(1,?)",
            [serde_json::to_vec(&document)?],
        )?;
        tx.commit()?;

        if let Some(work) = &self.workspace {
            // A local-only commit must never be included in a later successful mirror.
            if let Err(error) = replace_from(&self.dir.join(DATABASE), &work.path().join(DATABASE))
            {
                self.writes_stopped = true;
                return Err(error.context("snapshot failure"));
            }
        }
        for (id, row) in changed {
            self.modified.insert(id.clone(), version);
            self.rows.insert(id, row);
        }
        self.files.retain(|id, _| files.contains_key(id));
        for (id, file) in files {
            if !self.files.contains_key(id) {
                self.files.insert(id.clone(), file.clone());
            }
        }
        self.saved = next;
        Ok(())
    }

    pub fn maintain(&mut self, export: Option<PathBuf>) -> Result<()> {
        let result: String = self
            .connection
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        ensure!(result == "ok", "数据库完整性校验失败");
        check_attachments(&self.dir, &self.db)?;
        check_quota(&self.db, &self.saved)?;
        for name in preference_files(&self.dir, &self.db)? {
            ensure!(
                valid_prefs(&fs::read(self.dir.join(&name))?),
                "读取个人设置失败: {name}"
            );
        }
        println!(
            "Verified {} chats, {} messages, {} attachments",
            self.db["chats"].as_array().unwrap().len(),
            self.rows.len(),
            self.files.len()
        );
        if let Some(dest) = export.filter(|p| !p.as_os_str().is_empty()) {
            let dest = std::path::absolute(dest)?;
            ensure!(
                fs::symlink_metadata(&dest).is_err() && !dest.try_exists()?,
                "导出目录已存在"
            );
            let parent = dest.parent().context("导出目录无效")?;
            let stage = private_temp(parent, ".pending-")?;
            copy_assets(&self.dir, stage.path(), &self.db)?;
            replace_file(&stage.path().join("chat.json"), &self.saved)?;
            fs::rename(stage.path(), dest)?;
        }
        Ok(())
    }
}

fn stage_migration(dir: &Path, work: &Path, legacy: &Path) -> Result<()> {
    let original = fs::read(legacy)?;
    let db = read_database(&original)?;
    ensure!(!db["cloud"].is_null(), "需要云端数据目录");
    check_attachments(dir, &db)?;
    let trial = work.join("trial");
    let restore = trial.join("restore");
    private_directory(&trial)?;
    copy_assets(dir, &trial, &db)?;
    replace_file(&trial.join("chat.json"), &original)?;
    Storage::open_inner(trial.clone(), true, false)?.maintain(None)?;
    Storage::open_inner(trial.clone(), true, false)?.maintain(Some(restore.clone()))?;
    let actual: Value = serde_json::from_slice(&fs::read(restore.join("chat.json"))?)?;
    ensure!(snapshot_document(&db) == actual, "迁移后数据校验不一致");
    let backup = private_temp(dir, "pre-migration-")?;
    for name in preference_files(&trial, &db)? {
        copy_private(&trial.join(&name), &backup.path().join(&name))?;
    }
    copy_private(&trial.join("chat.json"), &backup.path().join("chat.json"))?;
    let _ = backup.keep();
    replace_from(&dir.join(DATABASE), &trial.join(DATABASE))?;
    fs::remove_dir_all(trial)?;
    Ok(())
}

fn check_quota(db: &Value, bytes: &[u8]) -> Result<()> {
    if db["cloud"].is_null() || bytes.len() <= LIMIT / 6 {
        return Ok(());
    }
    // serde_json already matches Go's compact UTF-8 except HTML and JS line separators.
    let mut length = bytes.len();
    for (i, byte) in bytes.iter().enumerate() {
        length += match byte {
            b'<' | b'>' | b'&' => 5,
            0xe2 if matches!(bytes.get(i + 1..i + 3), Some([0x80, 0xa8 | 0xa9])) => 3,
            _ => 0,
        };
    }
    ensure!(length <= LIMIT, "云端存储已满");
    Ok(())
}

fn read_database(bytes: &[u8]) -> Result<Value> {
    normalize(serde_json::from_slice(bytes).context("读取聊天数据失败")?)
}

const OPTIONAL_MAPS: &[&str] = &[
    "security",
    "push",
    "readPrivate",
    "privacy",
    "deleteAfter",
    "pendingCleanup",
    "devices",
    "greetings",
    "groupLinks",
    "pointOrders",
    "memeFiles",
    "retention",
];

fn defaults(value: &mut Value, template: &Value) -> Result<()> {
    let fields = value.as_object_mut().context("无法识别聊天数据格式")?;
    for (name, fallback) in template.as_object().unwrap() {
        if !fields.contains_key(name) {
            let alias = fields
                .keys()
                .find(|k| k.eq_ignore_ascii_case(name))
                .cloned();
            let initial = alias
                .and_then(|k| fields.remove(&k))
                .unwrap_or_else(|| fallback.clone());
            fields.insert(name.clone(), initial);
        }
        let field = fields.get_mut(name).unwrap();
        if field.is_null() {
            *field = fallback.clone();
        }
        ensure!(
            std::mem::discriminant(field) == std::mem::discriminant(fallback)
                && (!fallback.is_number() || field.is_i64()),
            "无法识别聊天数据格式"
        );
    }
    Ok(())
}

fn normalize(mut db: Value) -> Result<Value> {
    ensure!(
        db["format"] == 1
            && db["sessions"].is_object()
            && db["files"].is_object()
            && db["users"].is_array(),
        "无法识别聊天数据格式"
    );
    defaults(&mut db, &json!({"chats":[], "posts":[], "messageTasks":[]}))?;
    for &key in OPTIONAL_MAPS {
        if db[key].is_null() {
            db[key] = json!({});
        }
        ensure!(db[key].is_object(), "无法识别聊天数据格式");
    }
    for files in db["memeFiles"].as_object().unwrap().values() {
        ensure!(
            files.is_array() && arr(files).iter().all(Value::is_string),
            "图库数据损坏"
        );
    }
    for rules in db["retention"].as_object().unwrap().values() {
        ensure!(rules.is_object(), "消息保留设置损坏");
    }
    for task in arr(&db["messageTasks"]) {
        ensure!(
            ["id", "owner", "chat", "text", "reminder"]
                .iter()
                .all(|k| task[*k].is_string())
                && task["due"].is_i64(),
            "消息任务记录损坏"
        );
    }
    let profile = json!({"id":"","name":"","handle":"","avatar":"","bio":"","region":"","gender":"",
        "online":false,"callable":false,"blocked":false});
    let users = db["users"].as_array_mut().unwrap();
    for user in users.iter_mut() {
        defaults(user, &profile)?;
        ensure!(safe_id(s(user, "id")), "账号编号错误");
    }
    ensure!(
        users.iter().any(|user| user["id"] == "owner"),
        "无法识别聊天数据格式"
    );
    if !db["cloud"].is_null() {
        let cloud = &mut db["cloud"];
        defaults(
            cloud,
            &json!({"Logins":{},"Expires":{},"Contacts":{},"Pending":{}}),
        )?;
        for login in cloud["Logins"].as_object_mut().unwrap().values_mut() {
            defaults(login, &json!({"UID":"","Salt":"","Hash":""}))?;
        }
        for key in ["Contacts", "Pending"] {
            for ids in cloud[key].as_object_mut().unwrap().values_mut() {
                if ids.is_null() {
                    *ids = json!([]);
                }
                ensure!(ids.is_array(), "无法识别聊天数据格式");
            }
        }
    }
    for file in db["files"].as_object_mut().unwrap().values_mut() {
        defaults(
            file,
            &json!({"id":"","owner":"","mime":"","name":"","kind":"","size":0}),
        )?;
    }
    for chat in db["chats"].as_array_mut().unwrap() {
        ensure!(chat["id"].is_string(), "消息记录损坏");
        defaults(
            chat,
            &json!({"members":[],"messages":[],"receipts":{},"name":"","notice":"","leader":""}),
        )?;
        let members = chat["members"].as_array().unwrap();
        ensure!(members.iter().all(Value::is_string), "无法识别聊天数据格式");
        if members.len() > 2 && chat["leader"] == "" {
            chat["leader"] = members[0].clone();
        }
        for receipt in chat["receipts"].as_object_mut().unwrap().values_mut() {
            defaults(receipt, &json!({"delivered":0,"read":0}))?;
        }
        for message in chat["messages"].as_array_mut().unwrap() {
            normalize_message(message)?;
        }
    }
    for post in db["posts"].as_array_mut().unwrap() {
        defaults(
            post,
            &json!({"id":"","from":"","at":0,"text":"","files":[],"likes":[],"comments":[],
                "topics":[],"favorites":[]}),
        )?;
        ensure!(
            post.get("audience")
                .is_none_or(|v| v.is_array() && arr(v).iter().all(Value::is_string))
                && post.get("due").is_none_or(Value::is_i64)
                && post.get("video").is_none_or(Value::is_string)
                && arr(&post["topics"]).iter().all(Value::is_string)
                && arr(&post["favorites"]).iter().all(Value::is_string),
            "朋友圈记录损坏"
        );
        for comment in post["comments"].as_array_mut().unwrap() {
            defaults(comment, &json!({"from":"","at":0,"text":""}))?;
        }
    }
    for entry in db["security"].as_object_mut().unwrap().values_mut() {
        defaults(
            entry,
            &json!({"public":"","otp":"","pending":"","until":0,"last":0,"codes":[]}),
        )?;
    }
    for order in db["pointOrders"].as_object_mut().unwrap().values_mut() {
        defaults(
            order,
            &json!({"id":"","chat":"","from":"","kind":"","note":"","total":0,
            "count":0,"at":0,"expires":0,"eligible":[],"claims":[],"closed":"","closedAt":0}),
        )?;
    }
    Ok(db)
}

fn normalize_message(message: &mut Value) -> Result<()> {
    ensure!(message["id"].is_string(), "消息记录损坏");
    defaults(
        message,
        &json!({"from":"","at":0,"text":"","kind":"","file":"","name":"","reply":"",
        "size":0,"revoked":false,"mentions":[],"reactions":{}}),
    )?;
    if !message["poll"].is_null() {
        defaults(
            &mut message["poll"],
            &json!({"options":[],"votes":{},"closed":false}),
        )?;
    }
    Ok(())
}

fn omit(value: &mut Value, keys: &[&str]) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    for &key in keys {
        if let Some(field) = object.get(key)
            && (field.is_null()
                || field == ""
                || field == 0
                || field == false
                || field.as_array().is_some_and(Vec::is_empty)
                || field.as_object().is_some_and(serde_json::Map::is_empty))
        {
            object.shift_remove(key);
        }
    }
}

pub(crate) fn compact_message(message: &mut Value) {
    omit(
        message,
        &[
            "file",
            "name",
            "reply",
            "size",
            "revoked",
            "mentions",
            "reactions",
            "poll",
        ],
    );
}

fn snapshot_document(db: &Value) -> Value {
    let mut doc = db.clone();
    for profile in doc["users"].as_array_mut().unwrap() {
        omit(profile, &["region", "gender", "handle", "bio", "blocked"]);
    }
    for chat in doc["chats"].as_array_mut().unwrap() {
        omit(chat, &["receipts", "leader", "notice", "meeting"]);
        if let Some(messages) = chat["messages"].as_array_mut() {
            for message in messages {
                compact_message(message);
            }
        }
    }
    for record in doc["security"].as_object_mut().unwrap().values_mut() {
        omit(
            record,
            &["public", "otp", "pending", "until", "last", "codes"],
        );
    }
    for order in doc["pointOrders"].as_object_mut().unwrap().values_mut() {
        omit(order, &["eligible", "claims", "closed", "closedAt"]);
    }
    omit(&mut doc, OPTIONAL_MAPS);
    omit(&mut doc, &["messageTasks"]);
    for field in ["cloud", "vapid"] {
        if doc[field].is_null() {
            doc.as_object_mut().unwrap().shift_remove(field);
        }
    }
    doc
}

fn safe_id(id: &str) -> bool {
    !matches!(id, "" | "." | "..") && !id.contains(['/', '\\', ':', '\0'])
}

fn validate_upload(id: &str, file: &Value) -> Result<()> {
    ensure!(
        file["id"] == id && safe_id(id) && id.len() > 2 && id.starts_with("f_"),
        "附件编号错误"
    );
    Ok(())
}

fn check_attachments(dir: &Path, db: &Value) -> Result<()> {
    for (id, file) in db["files"].as_object().unwrap() {
        validate_upload(id, file)?;
        let metadata = fs::symlink_metadata(dir.join("files").join(id));
        ensure!(
            metadata.is_ok_and(|m| m.is_file() && Some(m.len()) == file["size"].as_u64()),
            "附件丢失或长度异常 {id}"
        );
    }
    Ok(())
}

fn preference_files(dir: &Path, db: &Value) -> Result<Vec<String>> {
    let mut result = Vec::new();
    for user in db["users"].as_array().unwrap() {
        let id = user["id"].as_str().context("账号编号错误")?;
        ensure!(safe_id(id), "账号编号错误");
        let name = format!("prefs-{id}.json");
        if dir.join(&name).try_exists()? {
            result.push(name);
        }
    }
    Ok(result)
}

fn copy_assets(source: &Path, dest: &Path, db: &Value) -> Result<()> {
    private_directory(&dest.join("files"))?;
    for id in db["files"].as_object().unwrap().keys() {
        copy_private(&source.join("files").join(id), &dest.join("files").join(id))?;
    }
    for name in preference_files(source, db)? {
        copy_private(&source.join(&name), &dest.join(&name))?;
    }
    Ok(())
}

fn private_directory(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)
}

fn private_temp(parent: &Path, prefix: &str) -> io::Result<TempDir> {
    let mut builder = Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.prefix(prefix).tempdir_in(parent)
}

fn file_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.read(true).write(true);
    options
}

fn private_file(path: &Path, create: bool) -> io::Result<File> {
    file_options().create(create).open(path)
}

fn copy_private(source: &Path, dest: &Path) -> Result<()> {
    ensure!(fs::symlink_metadata(source)?.is_file(), "不支持符号链接");
    let mut input = File::open(source)?;
    let mut output = file_options().create_new(true).open(dest)?;
    io::copy(&mut input, &mut output)?;
    output.sync_all()?;
    Ok(())
}

fn replace_from(path: &Path, source: &Path) -> Result<()> {
    let mut file = File::open(source)?;
    replace(path, |out| io::copy(&mut file, out).map(|_| ()))
}

pub(crate) fn replace_file(path: &Path, bytes: &[u8]) -> Result<()> {
    replace(path, |out| out.write_all(bytes))
}

fn replace(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> Result<()> {
    let mut pending = Builder::new()
        .prefix(".pending-")
        .tempfile_in(path.parent().context("文件路径无效")?)?;
    write(pending.as_file_mut())?;
    pending.as_file().sync_all()?;
    pending.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_history_rewrite_rolls_back_earlier_updates_and_delta_versions() -> Result<()> {
        let dir = private_temp(Path::new("."), ".storage-test-")?;
        let mut storage = Storage::open_inner(dir.path().into(), false, false)?;
        storage.db["chats"][0]["messages"] = json!([
            {"id":"one","from":"owner","at":1,"kind":"text","text":"original"},
            {"id":"two","from":"owner","at":2,"kind":"text","text":"second"}
        ]);
        storage.save(1)?;
        let messages = &mut storage.db["chats"][0]["messages"];
        messages[0]["text"] = json!("uncommitted");
        messages.as_array_mut().unwrap().pop();
        assert!(storage.save(2).is_err());
        assert_eq!(storage.db["chats"][0]["messages"][0]["text"], "original");
        assert_eq!(storage.modified["one"], 1);
        storage.db["chats"][0]["messages"][1]["revoked"] = json!(true);
        storage.save(3)?;
        assert_eq!(storage.modified["one"], 1);
        assert_eq!(storage.modified["two"], 3);
        drop(storage);
        let reopened = Storage::open_inner(dir.path().into(), true, false)?;
        let messages = &reopened.db["chats"][0]["messages"];
        assert_eq!(messages[0]["text"], "original");
        assert_eq!(messages[1]["revoked"], true);
        Ok(())
    }
}
