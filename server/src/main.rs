mod accounts;
mod admin;
mod ai;
mod calls;
mod files;
mod http;
mod messaging;
mod points;
mod privacy;
mod push;
mod sfu;
mod social;
mod storage;
mod sync;
use sync::valid_prefs;

use axum::response::{IntoResponse, Response};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    ops::{Deref, DerefMut},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use storage::Storage;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DESKTOP_VERSION: &str = "1.7.0";
type Shared = Arc<Mutex<App>>;
type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
struct ApiError(u16, String);

fn err(status: u16, message: &str) -> ApiError {
    ApiError(status, message.to_owned())
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    eprintln!("读写聊天数据失败: {e}");
    err(500, "读写聊天数据失败，请检查可用磁盘空间和目录权限")
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            axum::http::StatusCode::from_u16(self.0).unwrap(),
            axum::Json(json!({"error":self.1})),
        )
            .into_response()
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn key() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>())
}

fn digest(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}

fn valid(value: &str, max: usize) -> bool {
    !value.contains('\0') && value.chars().count() <= max
}

fn nonce(value: &str) -> bool {
    (16..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn s<'a>(p: &'a Value, field: &str) -> &'a str {
    p[field].as_str().unwrap_or_default()
}

fn arr(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn user(db: &Value, uid: &str) -> Option<usize> {
    arr(&db["users"]).iter().position(|u| u["id"] == uid)
}

fn chat(db: &Value, uid: &str, id: &str) -> Option<usize> {
    arr(&db["chats"])
        .iter()
        .position(|c| c["id"] == id && arr(&c["members"]).iter().any(|v| v == uid))
}

fn friends(db: &Value, uid: &str, peer: &str) -> bool {
    uid == peer || arr(&db["cloud"]["Contacts"][uid]).iter().any(|v| v == peer)
}

fn archived(c: &Value, db: &Value) -> bool {
    s(c, "leader").is_empty()
        && arr(&c["members"]).iter().any(|id| {
            user(db, id.as_str().unwrap())
                .is_some_and(|index| db["users"][index]["deleted"] == true)
        })
}

fn make_chat(db: &mut Value, members: Vec<String>, name: &str) -> String {
    let group = members.len() > 2;
    if !group
        && let Some(c) = arr(&db["chats"]).iter().find(|c| {
            let ids = arr(&c["members"]);
            s(c, "leader").is_empty()
                && ids.len() == members.len()
                && members.iter().all(|id| ids.iter().any(|v| v == id))
        })
    {
        return s(c, "id").to_owned();
    }
    let id = format!("c_{}", key());
    let leader = if group { members[0].as_str() } else { "" };
    db["chats"].as_array_mut().unwrap().push(json!({
        "id":id,"name":if group {name} else {""},"leader":leader,"notice":"",
        "receipts":{},"members":members,"messages":[]
    }));
    id
}

struct App {
    storage: Storage,
    host: String,
    dev: bool,
    version: i64,
    epoch: String,
    changed: tokio::sync::watch::Sender<i64>,
    last_seen: HashMap<String, i64>,
    limits: HashMap<String, (i64, usize)>,
    mailer: Option<accounts::Mailer>,
    next_expiry: i64,
    next_message_expiry: i64,
    calls: calls::Calls,
    sfu: sfu::Meetings,
    ops: admin::Operations,
}

impl Deref for App {
    type Target = Storage;
    fn deref(&self) -> &Storage {
        &self.storage
    }
}
impl DerefMut for App {
    fn deref_mut(&mut self) -> &mut Storage {
        &mut self.storage
    }
}

impl App {
    fn limit(&mut self, key: &str, count: usize, seconds: i64) -> ApiResult<()> {
        let time = now() / 1000;
        let busy = || err(429, "尝试次数过多，请稍后再试");
        if self.limits.len() > 5000 {
            self.limits.retain(|_, (start, _)| time - *start < 3600);
            if self.limits.len() > 5000 {
                return Err(busy());
            }
        }
        let entry = self.limits.entry(key.to_owned()).or_insert((time, 0));
        if time - entry.0 >= seconds {
            *entry = (time, 0);
        }
        if entry.1 >= count {
            return Err(busy());
        }
        entry.1 += 1;
        Ok(())
    }
    fn bump(&mut self) {
        self.version += 1;
        self.changed.send_replace(self.version);
    }
    fn save(&mut self) -> ApiResult<()> {
        self.storage.save(self.version + 1).map_err(internal)?;
        self.bump();
        Ok(())
    }
}

fn usage() -> ! {
    eprintln!("用法: mychat -data <目录> [-migrate-check | -export-legacy <新目录>]");
    std::process::exit(2)
}

fn options() -> (PathBuf, bool, Option<PathBuf>) {
    let mut args = env::args().skip(1);
    let (mut data, mut check, mut export) = (None, false, None);
    while let Some(arg) = args.next() {
        let (flag, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
        match flag {
            "-data" | "--data" | "-export-legacy" | "--export-legacy" => {
                let path = value
                    .map(str::to_owned)
                    .or_else(|| args.next())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| usage());
                if flag.ends_with("data") {
                    data = Some(PathBuf::from(path));
                } else {
                    export = Some(PathBuf::from(path));
                }
            }
            "-migrate-check" | "--migrate-check" | "-cloud" | "--cloud" => {
                let enabled = match value.unwrap_or("true").to_ascii_lowercase().as_str() {
                    "true" | "t" | "1" => true,
                    "false" | "f" | "0" => false,
                    _ => usage(),
                };
                if flag.ends_with("migrate-check") {
                    check = enabled;
                }
            }
            _ => usage(),
        }
    }
    (data.unwrap_or_else(|| usage()), check, export)
}

async fn run() -> anyhow::Result<()> {
    let (dir, verify, export) = options();
    let maintenance = verify || export.is_some();
    let mut storage = Storage::open(dir, maintenance)?;
    if maintenance {
        return storage.maintain(export);
    }
    let port = match env::var("PORT").unwrap_or_default().as_str() {
        "" => 8080,
        raw => raw
            .parse::<u16>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| anyhow::anyhow!("PORT 端口无效"))?,
    };
    let bind = match env::var("MYCHAT_BIND_ALL").unwrap_or_default().as_str() {
        "" | "0" => "127.0.0.1",
        "1" => "0.0.0.0",
        _ => anyhow::bail!("MYCHAT_BIND_ALL 只能设置为 0 或 1"),
    };
    let mut host = env::var("MYCHAT_HOST").unwrap_or_default();
    let dev = host.is_empty();
    if dev {
        host = format!("127.0.0.1:{port}");
    } else if host.split('.').any(|part| {
        part.is_empty()
            || part.len() > 63
            || part.starts_with('-')
            || part.ends_with('-')
            || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        anyhow::bail!("MYCHAT_HOST 应只填写域名");
    }
    let version = now();
    if storage.db["cloud"].is_null() {
        let db = &storage.db;
        anyhow::ensure!(
            arr(&db["users"]).len() == 1
                && arr(&db["chats"]).len() == 1
                && arr(&db["chats"][0]["messages"]).is_empty()
                && db["files"] == json!({})
                && arr(&db["posts"]).is_empty(),
            "云端必须使用独立数据目录"
        );
        storage.db["cloud"] = json!({"Logins":{},"Contacts":{},"Pending":{},"Expires":{}});
        storage.save(version)?;
    }
    let ops = admin::Operations::new()?;
    ops.validate(&storage.db)?;
    let app = Arc::new(Mutex::new(App {
        storage,
        host: host.clone(),
        dev,
        version,
        epoch: key(),
        changed: tokio::sync::watch::channel(version).0,
        last_seen: HashMap::new(),
        limits: HashMap::new(),
        mailer: accounts::Mailer::from_env()?,
        next_expiry: 0,
        next_message_expiry: 0,
        calls: Default::default(),
        sfu: sfu::Meetings::from_env(dev)?,
        ops,
    }));
    let listener = tokio::net::TcpListener::bind((bind, port)).await?;
    push::start(app.clone())?;
    {
        let mut a = app.lock().unwrap();
        a.cleanup_accounts(now())
            .map_err(|error| anyhow::anyhow!(error.1))?;
        a.publish_posts(now())
            .map_err(|error| anyhow::anyhow!(error.1))?;
        a.run_message_tasks(now())
            .map_err(|error| anyhow::anyhow!(error.1))?;
        a.sample_resources();
    }
    tokio::spawn(sync::presence(app.clone()));
    let router = axum::Router::new().fallback(http::handle).with_state(app);
    println!("MyChat ready {host} {bind}:{port}");
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM");
        tokio::select! {
            _ = terminate.recv() => (),
            _ = tokio::signal::ctrl_c() => (),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await.expect("Ctrl-C");
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("MyChat: {e:#}");
        std::process::exit(1);
    }
}
