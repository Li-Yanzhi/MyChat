use super::*;
use axum::{Json, body::to_bytes, extract::Request, http::Method};
use std::{collections::HashSet, path::Path, time::Instant};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);
const INVALID_ADMINS: &str = "MYCHAT_ADMIN_USER_IDS 必须填写已注册且未停用的用户 ID，以逗号分隔";

fn sampled_at() -> String {
    OffsetDateTime::now_utc().format(&Rfc3339).unwrap()
}

#[derive(Default)]
struct Traffic {
    completed: u64,
    errors: u64,
    in_flight: u64,
    timed: u64,
    elapsed: Duration,
}

pub(crate) struct Operations {
    admins: HashSet<String>,
    traffic: Traffic,
    started: Instant,
    system: System,
    runtime: Option<(Instant, Value)>,
    application: Option<(Instant, Value)>,
}

impl Operations {
    pub(crate) fn new() -> anyhow::Result<Self> {
        let configured = std::env::var("MYCHAT_ADMIN_USER_IDS").unwrap_or_default();
        let mut admins = HashSet::new();
        if !configured.trim().is_empty() {
            for uid in configured.split(',').map(str::trim) {
                anyhow::ensure!(!matches!(uid, "" | "owner"), INVALID_ADMINS);
                admins.insert(uid.to_owned());
            }
        }
        let mut monitor = Self {
            admins,
            started: Instant::now(),
            system: System::new(),
            traffic: Traffic::default(),
            runtime: None,
            application: None,
        };
        if !monitor.admins.is_empty() {
            monitor.refresh_process();
        }
        Ok(monitor)
    }

    pub(crate) fn validate(&self, db: &Value) -> anyhow::Result<()> {
        let logins = db["cloud"]["Logins"].as_object();
        for uid in &self.admins {
            anyhow::ensure!(
                logins.is_some_and(|l| l.values().any(|v| s(v, "UID") == uid))
                    && user(db, uid).is_some_and(|i| db["users"][i]["blocked"] != true),
                INVALID_ADMINS
            );
        }
        Ok(())
    }

    pub(crate) fn begin(&mut self) {
        if !self.admins.is_empty() {
            self.traffic.in_flight += 1;
        }
    }

    pub(crate) fn observe(&mut self, path: &str, status: Option<u16>, elapsed: Duration) {
        if self.admins.is_empty() {
            return;
        }
        let traffic = &mut self.traffic;
        traffic.in_flight = traffic.in_flight.saturating_sub(1);
        traffic.completed += 1;
        traffic.errors += u64::from(status.is_some_and(|code| code >= 500));
        if status.is_some() && !matches!(path, "/api/state" | "/api/relay" | "/api/meeting") {
            traffic.timed += 1;
            traffic.elapsed += elapsed;
        }
    }

    fn traffic(&self) -> Value {
        let t = &self.traffic;
        let mut result = json!({
            "completedRequests":t.completed, "serverErrors":t.errors,
            "inFlightRequests":t.in_flight, "timedRequests":t.timed
        });
        if t.timed != 0 {
            result["averageRequestMs"] = json!(t.elapsed.as_secs_f64() * 1000.0 / t.timed as f64);
        }
        result
    }

    fn refresh_process(&mut self) -> Pid {
        let pid = Pid::from_u32(std::process::id());
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_memory().with_cpu(),
        );
        pid
    }

    fn runtime(&mut self, dir: &Path) -> Value {
        if let Some((time, sample)) = &self.runtime
            && time.elapsed() < SAMPLE_INTERVAL
        {
            return sample.clone();
        }
        let pid = self.refresh_process();
        let process = self.system.process(pid);
        let processors = std::thread::available_parallelism().map_or(1, usize::from);
        let cpu = process.map_or(0.0, |p| p.cpu_usage()) / processors as f32;
        let mut result = json!({
            "sampledAt":sampled_at(), "uptimeSeconds":self.started.elapsed().as_secs_f64(),
            "operatingSystem":System::long_os_version().unwrap_or_else(|| std::env::consts::OS.to_owned()),
            "framework":"Rust", "logicalProcessors":processors, "cpuPercent":cpu.clamp(0.0,100.0),
            "workingSetBytes":process.map_or(0, |p| p.memory()),
            "managedMemoryBytes":0
        });
        // Resolve mounted folders and directory links before querying the backing volume.
        match dir
            .canonicalize()
            .and_then(|path| Ok((fs2::total_space(&path)?, fs2::available_space(path)?)))
        {
            Ok((total, available)) => {
                result["diskTotalBytes"] = json!(total);
                result["diskAvailableBytes"] = json!(available);
            }
            Err(e) => eprintln!("无法读取数据卷容量: {e}"),
        }
        self.runtime = Some((Instant::now(), result.clone()));
        result
    }
}

fn kind(item: &Value) -> &str {
    match s(item, "kind") {
        "" => "unknown",
        k => k,
    }
}

impl App {
    fn admin_actor(&self, session: &str) -> ApiResult<&str> {
        if self.ops.admins.is_empty() {
            return Err(err(404, "管理后台未启用"));
        }
        if session.is_empty() || session == digest("") {
            return Err(err(401, "请在 MyChat 首页登录后打开管理后台"));
        }
        let uid = s(&self.db["sessions"], session);
        if !self.valid_session(uid, session) {
            return Err(err(401, "登录已失效，请重新登录"));
        }
        if !self.ops.admins.contains(uid) {
            return Err(err(403, "此账号没有管理权限"));
        }
        Ok(uid)
    }

    pub(crate) fn require_admin(&self, session: &str) -> ApiResult<()> {
        self.admin_actor(session).map(|_| ())
    }

    fn registered(&self, uid: &str) -> ApiResult<usize> {
        user(&self.db, uid).ok_or_else(|| err(500, "已注册账号缺少用户资料"))
    }

    fn summary(&self, handle: &str, uid: &str, active: usize) -> ApiResult<Value> {
        let profile = &self.db["users"][self.registered(uid)?];
        let blocked = profile["blocked"] == true;
        Ok(json!({
            "id":uid, "handle":handle, "name":s(profile,"name"), "blocked":blocked,
            "administrator":self.ops.admins.contains(uid),
            "online":!blocked && self.last_seen.contains_key(uid),
            "activeSessions":if blocked {0} else {active}
        }))
    }

    fn admin_users(&self) -> ApiResult<Value> {
        let time = now() / 1000;
        let mut sessions = HashMap::new();
        for (session, uid) in self.db["sessions"].as_object().unwrap() {
            if self.db["cloud"]["Expires"][session]
                .as_i64()
                .unwrap_or_default()
                > time
            {
                *sessions
                    .entry(uid.as_str().unwrap_or_default())
                    .or_default() += 1usize;
            }
        }
        let mut logins: Vec<_> = self.db["cloud"]["Logins"]
            .as_object()
            .unwrap()
            .iter()
            .collect();
        logins.sort_unstable_by_key(|(handle, _)| *handle);
        let users = logins
            .into_iter()
            .map(|(handle, login)| {
                let uid = s(login, "UID");
                self.summary(handle, uid, sessions.get(uid).copied().unwrap_or_default())
            })
            .collect::<ApiResult<Vec<_>>>()?;
        Ok(Value::Array(users))
    }

    fn manage(&mut self, actor: &str, uid: &str, action: &str) -> ApiResult<Value> {
        let handle = self.db["cloud"]["Logins"]
            .as_object()
            .unwrap()
            .iter()
            .find(|(_, login)| s(login, "UID") == uid)
            .map(|(handle, _)| handle.clone())
            .ok_or_else(|| err(404, "未找到注册账号"))?;
        if self.ops.admins.contains(uid) {
            return Err(err(403, "不能在后台更改管理员账号"));
        }
        let i = self.registered(uid)?;
        let was_blocked = self.db["users"][i]["blocked"] == true;
        let blocked = match action {
            "disable" => true,
            "enable" => false,
            _ => was_blocked,
        };
        let sessions: Vec<_> = self.db["sessions"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, owner)| *owner == uid)
            .map(|(key, _)| key.clone())
            .collect();
        let revoke = matches!(action, "disable" | "signout");
        if blocked != was_blocked || (revoke && !sessions.is_empty()) {
            self.db["users"][i]["blocked"] = json!(blocked);
            if revoke {
                for session in &sessions {
                    self.expire_device(session);
                }
            }
            self.save()?;
            if revoke {
                self.last_seen.remove(uid);
            }
            self.ops.application = None;
            eprintln!(
                "管理员 {actor} 执行 {action}，目标 {uid}，撤销会话 {}",
                if revoke { sessions.len() } else { 0 }
            );
        }
        let time = now() / 1000;
        let active = sessions
            .iter()
            .filter(|key| {
                self.db["cloud"]["Expires"][key.as_str()]
                    .as_i64()
                    .unwrap_or_default()
                    > time
            })
            .count();
        self.summary(&handle, uid, active)
    }

    fn application_metrics(&mut self) -> ApiResult<Value> {
        if let Some((time, sample)) = &self.ops.application
            && time.elapsed() < SAMPLE_INTERVAL
        {
            return Ok(sample.clone());
        }
        let logins = self.db["cloud"]["Logins"].as_object().unwrap();
        let (mut blocked, mut online) = (0, 0);
        for login in logins.values() {
            let uid = s(login, "UID");
            if self.db["users"][self.registered(uid)?]["blocked"] == true {
                blocked += 1;
            } else if self.last_seen.contains_key(uid) {
                online += 1;
            }
        }
        let chats = arr(&self.db["chats"]);
        let mut by_type: HashMap<&str, usize> = HashMap::new();
        let (mut messages, mut attached) = (0, 0);
        for message in chats.iter().flat_map(|c| arr(&c["messages"])) {
            let name = if message["revoked"] == true {
                "revoked"
            } else {
                kind(message)
            };
            *by_type.entry(name).or_default() += 1;
            messages += 1;
            attached += usize::from(!s(message, "file").is_empty());
        }
        let files = self.db["files"].as_object().unwrap();
        let mut groups: HashMap<&str, (usize, u64)> = HashMap::new();
        let mut bytes = 0;
        for file in files.values() {
            let size = file["size"].as_u64().unwrap_or_default();
            bytes += size;
            let group = groups.entry(kind(file)).or_default();
            group.0 += 1;
            group.1 += size;
        }
        let attachments: HashMap<_, _> = groups
            .into_iter()
            .map(|(k, (count, size))| (k, json!({"count":count,"bytes":size})))
            .collect();
        let result = json!({
            "sampledAt":sampled_at(), "accounts":logins.len(), "blockedAccounts":blocked,
            "onlineAccounts":online, "conversations":chats.len(), "messages":messages,
            "messagesWithAttachments":attached, "messagesByType":by_type,
            "attachments":files.len(), "attachmentBytes":bytes, "attachmentsByType":attachments
        });
        self.ops.application = Some((Instant::now(), result.clone()));
        Ok(result)
    }

    fn admin_status(&mut self) -> ApiResult<Value> {
        let application = self.application_metrics()?;
        let runtime = self.ops.runtime(&self.storage.dir);
        Ok(json!({
            "status":if self.writes_stopped {"storage-write-stopped"} else {"ok"},
            "version":VERSION, "runtime":runtime, "traffic":self.ops.traffic(), "application":application
        }))
    }
}

pub(crate) async fn api(
    app: Shared,
    session: &str,
    action: &str,
    req: Request,
) -> ApiResult<Response> {
    {
        let mut app = app.lock().unwrap();
        let actor = app.admin_actor(session)?.to_owned();
        match action {
            "status" | "users" => {
                if req.method() != Method::GET {
                    return Err(err(405, "仅支持 GET"));
                }
                let data = if action == "status" {
                    app.admin_status()?
                } else {
                    app.admin_users()?
                };
                return Ok(Json(data).into_response());
            }
            "users/action" => {
                if req.method() != Method::POST {
                    return Err(err(405, "仅支持 POST"));
                }
                app.limit(&format!("admin-write:{actor}"), 30, 60)
                    .map_err(|_| err(429, "管理操作过于频繁"))?;
            }
            _ => return Err(err(404, "未找到管理接口")),
        }
    }
    let is_json = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<mime::Mime>().ok())
        .is_some_and(|m| {
            m.type_() == mime::APPLICATION
                && (m.subtype() == mime::JSON || m.suffix() == Some(mime::JSON))
        });
    if !is_json {
        return Err(err(415, "请使用 JSON 请求"));
    }
    let bytes = to_bytes(req.into_body(), 2048)
        .await
        .map_err(|_| err(413, "请求内容过大"))?;
    let invalid = || err(400, "无效的管理请求");
    let input: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let mut uid = "";
    let mut operation = "";
    if !input.is_null() {
        for (field, value) in input.as_object().ok_or_else(invalid)? {
            if field.eq_ignore_ascii_case("id") {
                uid = value.as_str().ok_or_else(invalid)?;
            }
            if field.eq_ignore_ascii_case("action") {
                operation = value.as_str().ok_or_else(invalid)?;
            }
        }
    }
    if uid.trim().is_empty() || !matches!(operation, "disable" | "enable" | "signout") {
        return Err(err(400, "无效的用户 ID 或管理操作"));
    }
    let mut app = app.lock().unwrap();
    let actor = app.admin_actor(session)?.to_owned();
    Ok(Json(app.manage(&actor, uid, operation)?).into_response())
}
