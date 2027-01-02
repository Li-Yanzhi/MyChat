use super::*;
use axum::{
    Json,
    extract::{ConnectInfo, FromRequestParts, Query, Request, State, ws::WebSocketUpgrade},
    http::{HeaderMap, Method, header},
};
use tower::ServiceExt;
use tower_http::services::ServeFile;

include!(concat!(env!("OUT_DIR"), "/assets.rs"));

struct Observation<'a> {
    app: &'a Shared,
    path: &'a str,
    start: std::time::Instant,
    status: Option<u16>,
}

impl Drop for Observation<'_> {
    fn drop(&mut self) {
        if let Ok(mut app) = self.app.lock() {
            app.ops
                .observe(self.path, self.status, self.start.elapsed());
        }
    }
}

pub async fn handle(
    State(app): State<Shared>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let start = std::time::Instant::now();
    let path = req.uri().path().to_owned();
    let (dev, host, media) = {
        let mut a = app.lock().unwrap();
        a.ops.begin();
        (a.dev, a.host.clone(), a.sfu.origins())
    };
    let mut observation = Observation {
        app: &app,
        path: &path,
        start,
        status: None,
    };
    let mut response = route(app.clone(), req, &path, dev, &host, addr)
        .await
        .unwrap_or_else(IntoResponse::into_response);
    observation.status = Some(response.status().as_u16());
    let h = response.headers_mut();
    let scheme = if dev { "ws" } else { "wss" };
    let policy = format!(
        "default-src 'none'; worker-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' blob: data: {scheme}://{host}{media}; img-src 'self' blob: data:; font-src 'self' data:; media-src 'self' blob: data:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );
    h.entry(header::CONTENT_SECURITY_POLICY)
        .or_insert_with(|| policy.parse().unwrap());
    h.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    if !dev && path != "/healthz" {
        h.insert(
            header::STRICT_TRANSPORT_SECURITY,
            "max-age=31536000".parse().unwrap(),
        );
    }
    response
}

fn token(h: &HeaderMap, dev: bool) -> Option<&str> {
    let name = if dev { "mychat-test" } else { "__Host-mychat" };
    h.get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|v| v.trim().split_once('='))
        .find_map(|(k, v)| (k == name).then_some(v))
}

async fn route(
    app: Shared,
    req: Request,
    path: &str,
    dev: bool,
    host: &str,
    addr: SocketAddr,
) -> ApiResult<Response> {
    if path == "/healthz" {
        return Ok(Json(json!({"status":"ok","version":VERSION})).into_response());
    }
    let h = req.headers();
    let origin = format!("{}://{host}", if dev { "http" } else { "https" });
    if !h
        .get(header::HOST)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(host.as_bytes()))
        || (h.contains_key(header::ORIGIN)
            || matches!(path, "/api/meeting" | "/api/relay" | "/api/sfu"))
            && !h
                .get(header::ORIGIN)
                .is_some_and(|v| v.as_bytes() == origin.as_bytes())
    {
        return Err(err(403, "请从 MyChat 正式地址访问"));
    }
    let get = req.method() == Method::GET;
    let post = req.method() == Method::POST;
    if !get
        && req.method() != Method::HEAD
        && !(post && h.get("x-mychat-client").is_some_and(|v| v == "1"))
    {
        return Err(err(403, "请求来源无效"));
    }
    let cookie = token(h, dev);
    let session = digest(cookie.unwrap_or(""));
    if path == "/admin" || path.starts_with("/admin/") {
        app.lock().unwrap().require_admin(&session)?;
        return serve(
            req,
            if matches!(path, "/admin" | "/admin/") {
                "/admin/index.html"
            } else {
                path
            },
        )
        .await;
    }
    if let Some(action) = path.strip_prefix("/api/admin/") {
        return admin::api(app, &session, action, req).await;
    }
    let Some(action) = path.strip_prefix("/api/") else {
        if path == "/" && cookie.is_none() {
            let agent = h
                .get(header::USER_AGENT)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            let register = req.uri().query().is_some_and(|q| q.contains("register"));
            if !register && !agent.contains("MyChatMac/") && !agent.contains("MyChatWindows/") {
                return serve(req, "/landing.html").await;
            }
        }
        return serve(req, path).await;
    };
    if action == "site" && get {
        let a = app.lock().unwrap();
        let mut site = a.site();
        if a.mailer.is_some() {
            site["emailRecovery"] = json!(true);
        }
        return Ok(Json(site).into_response());
    }
    if action == "version" && get {
        return Ok(Json(
            json!({"server":VERSION,"macOS":DESKTOP_VERSION,"windows":DESKTOP_VERSION}),
        )
        .into_response());
    }
    if matches!(
        action,
        "register" | "login" | "reset" | "logout" | "requestEmailReset" | "emailReset"
    ) {
        if !post {
            return Err(err(405, "仅支持 POST"));
        }
        let session = cookie.map(|_| session);
        let (parts, body) = req.into_parts();
        let p = if action == "logout" {
            json!({})
        } else {
            params(&read(body, 2048).await?)?
        };
        let action = action.to_owned();
        let (data, cookie) = tokio::task::spawn_blocking(move || {
            App::auth(
                &app,
                &action,
                session.as_deref(),
                &p,
                &parts.headers,
                &addr.ip().to_string(),
            )
        })
        .await
        .map_err(internal)??;
        let mut r = Json(data).into_response();
        if let Some(value) = cookie {
            r.headers_mut()
                .insert(header::SET_COOKIE, value.parse().map_err(internal)?);
        }
        return Ok(r);
    }
    let uid = {
        let mut a = app.lock().unwrap();
        let uid = s(&a.db["sessions"], &session).to_owned();
        let valid = cookie.is_some_and(|t| t.len() == 32) && a.authenticated(&uid, &session);
        if action == "session" {
            let mut status = json!({"loggedIn":valid});
            if valid
                && a.db["security"][&uid]["lockSeconds"]
                    .as_i64()
                    .unwrap_or_default()
                    > 0
            {
                status["remaining"] = json!(
                    a.db["cloud"]["Expires"][&session]
                        .as_i64()
                        .unwrap_or_default()
                        - now() / 1000
                );
            }
            return Ok(Json(status).into_response());
        }
        if a.in_maintenance(&uid) {
            return Err(err(503, "服务器维护中，请稍后重试"));
        }
        if !valid {
            return Err(err(401, "登录已失效，请重新登录"));
        }
        if let Some(due) = a.db["deleteAfter"][&uid].as_i64() {
            if action == "state" && get {
                return Ok(Json(json!({"deleteAfter":due})).into_response());
            }
            if action != "cancelDeletion" || !post {
                return Err(err(403, "账号正在注销冷静期"));
            }
        }
        if post {
            a.limit(&format!("write:{session}"), 200, 60)?;
        }
        if action != "cancelDeletion" && a.last_seen.insert(uid.clone(), now()).is_none() {
            a.bump();
        }
        uid
    };
    if get && action == "ai" {
        return Ok(Json(ai::status(&app.lock().unwrap())).into_response());
    }
    if get && matches!(action, "state" | "relay" | "meeting" | "sfu") {
        let Query(query) = Query::<HashMap<String, String>>::try_from_uri(req.uri())
            .map_err(|_| err(400, "请求参数有误"))?;
        if action == "state" {
            return sync::poll(app, &uid, &session, &query).await;
        }
        let (mut parts, _) = req.into_parts();
        let ws = WebSocketUpgrade::from_request_parts(&mut parts, &())
            .await
            .map_err(|_| err(400, "需要 WebSocket 连接"))?;
        if action == "sfu" {
            return sfu::websocket(app, uid, session, ws);
        }
        return calls::websocket(app, uid, session, action, query, ws).await;
    }
    if (get || req.method() == Method::HEAD)
        && let Some(id) = action.strip_prefix("file/")
    {
        return files::download(app, uid, id, req).await;
    }
    if action == "files" && get {
        let result = tokio::task::spawn_blocking(move || {
            let a = app.lock().unwrap();
            if !a.valid_session(&uid, &session) {
                return Err(err(401, "登录已失效，请重新登录"));
            }
            a.file_center(&uid)
        })
        .await
        .map_err(internal)??;
        return Ok(Json(result).into_response());
    }
    if !post {
        return Err(err(405, "不支持此请求方法"));
    }
    if action == "upload" {
        return files::upload(app, uid, session, req).await;
    }
    let mime = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap()
        .trim();
    if !mime.eq_ignore_ascii_case("application/json") && !mime.ends_with("+json") {
        return Err(err(415, "请使用 JSON 请求"));
    }
    let (parts, body) = req.into_parts();
    let bytes = read(
        body,
        match action {
            "prefs" => 512 << 10,
            "signal" => 100 << 10,
            _ => 256 << 10,
        },
    )
    .await?;
    let p = if action == "prefs" {
        Value::Null
    } else {
        params(&bytes)?
    };
    if action == "fileBatch" {
        return files::batch(app, uid, session, p).await;
    }
    if action == "ai" {
        return ai::run(app, uid, session, p).await;
    }
    let action = action.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        let mut a = app.lock().unwrap();
        if a.in_maintenance(&uid) {
            return Err(err(503, "服务器维护中，请稍后重试"));
        }
        if action == "cancelDeletion" && a.authenticated(&uid, &session) {
            return a.cancel_deletion(&uid, &p);
        }
        if !a.valid_session(&uid, &session) {
            return Err(err(401, "登录已失效，请重新登录"));
        }
        if action == "prefs" {
            return a.update_prefs(
                &uid,
                &parts.headers,
                std::str::from_utf8(&bytes).map_err(|_| err(400, "无效的 JSON 对象"))?,
            );
        }
        a.dispatch(&uid, &session, &action, &p)
    })
    .await
    .map_err(internal)??;
    Ok(Json(result).into_response())
}

async fn read(body: axum::body::Body, limit: usize) -> ApiResult<axum::body::Bytes> {
    axum::body::to_bytes(body, limit)
        .await
        .map_err(|_| err(413, "请求内容过大或不完整"))
}

fn params(bytes: &[u8]) -> ApiResult<Value> {
    let invalid = || err(400, "无效的 JSON 对象或请求参数");
    let mut p: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let fields = p.as_object_mut().ok_or_else(invalid)?;
    if fields
        .keys()
        .any(|k| k.bytes().any(|c| c.is_ascii_uppercase()))
    {
        *fields = std::mem::take(fields)
            .into_iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v))
            .collect();
    }
    for (k, v) in p.as_object().ok_or_else(invalid)? {
        let ok = match k.as_str() {
            "handle" | "password" | "code" | "recovery" | "actor" | "id" | "avatar" | "bio"
            | "region" | "gender" | "chat" | "text" | "kind" | "reply" | "file" | "to" | "call"
            | "type" | "invitecode" | "email" | "emailcode" | "newpassword" => v.is_string(),
            "name" => v.is_null() || v.is_string(),
            "enabled" => v.is_null() || v.is_boolean(),
            "merge" => v.is_boolean(),
            "due" => v.is_i64(),
            "amount" | "count" | "seconds" | "revision" => {
                v.as_i64().is_some_and(|n| i32::try_from(n).is_ok())
            }
            "members" | "add" | "files" | "audience" | "options" | "ids" | "alsoreply"
            | "topics" => v.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
            "acks" => v.as_array().is_some_and(|a| {
                a.iter().all(|r| {
                    r.is_object()
                        && r["chat"].is_string()
                        && ["read", "delivered"].iter().all(|k| {
                            r.get(*k).is_none_or(|v| {
                                v.as_i64().is_some_and(|n| i32::try_from(n).is_ok())
                            })
                        })
                })
            }),
            _ => true,
        };
        if !ok {
            return Err(invalid());
        }
    }
    Ok(p)
}

impl App {
    fn dispatch(&mut self, uid: &str, session: &str, action: &str, p: &Value) -> ApiResult<Value> {
        let allowed = match action {
            "access" | "lan" | "join" => false,
            "signal" => friends(&self.db, uid, s(p, "to")),
            "chat" | "edit" => arr(&p["members"])
                .iter()
                .chain(arr(&p["add"]))
                .all(|v| friends(&self.db, uid, v.as_str().unwrap())),
            _ => true,
        };
        if !allowed {
            return Err(err(403, "仅限好友或会话成员使用"));
        }
        match action {
            "exportData" | "deleteAccount" | "privacy" => {
                return self.privacy(action, uid, session, p);
            }
            "fileCleanup" => return self.cleanup_files(uid, p),
            "ack" => {
                if self.ack(uid, p)? {
                    self.save()?;
                }
                return Ok(json!({}));
            }
            "signal" => return self.signal(uid, session, p),
            "security" | "devices" | "signoutDevice" => {
                return self.account(action, uid, session, p);
            }
            "accountSecurity" | "reauthenticate" | "bindEmail" | "verifyEmail" | "unbindEmail"
            | "changePassword" | "ackLoginAlert" | "autoLock" | "activity" => {
                return self.account_security(action, uid, session, p);
            }
            "pushConfig" | "subscribe" | "unsubscribe" => {
                return self.push(action, uid, session, p);
            }
            _ => (),
        }
        if !valid(s(p, "text"), 16_000) {
            return Err(err(400, "消息请控制在 16000 个字符以内"));
        }
        let id = s(
            p,
            if action == "forwardBatch" {
                "id"
            } else {
                "chat"
            },
        );
        let index = chat(&self.db, uid, id);
        if matches!(action, "forwardBatch" | "schedule" | "points" | "edit")
            && index.is_some_and(|i| archived(&self.db["chats"][i], &self.db))
        {
            return Err(err(400, "对方已注销，无法发送新消息"));
        }
        let len = |a: &App, i: usize| arr(&a.db["chats"][i]["messages"]).len();
        let before = index.map_or(0, |i| len(self, i));
        let result = match action {
            "securitySetup" | "recoveryCodes" | "setOTP" | "registerKey" | "disableOTP" => {
                self.account(action, uid, session, p)
            }
            "points" | "settle" => self.points(action, uid, p),
            "friend" | "answerFriend" | "groupCode" | "joinCode" | "previewCode" | "group"
            | "chat" | "edit" | "poll" | "vote" | "closePoll" | "post" | "like" | "comment"
            | "removePost" | "favoritePost" | "cancelPost" => self.social(action, uid, p),
            "profile" | "react" | "forwardBatch" | "readPrivacy" | "send" | "revoke"
            | "editMessage" | "meme" | "schedule" | "remind" | "cancelTask" | "retention" => {
                self.messaging(action, uid, p)
            }
            _ => Err(err(400, "不支持此操作")),
        }?;
        self.save()?;
        if index.is_some_and(|i| len(self, i) > before) {
            self.notify(uid, id);
        }
        Ok(result)
    }
}

async fn serve(req: Request, path: &str) -> ApiResult<Response> {
    let missing = || err(404, "文件不存在");
    if !matches!(*req.method(), Method::HEAD | Method::GET) {
        return Err(missing());
    }
    let downloads = env::var_os("MYCHAT_DOWNLOADS").filter(|v| !v.is_empty());
    if let Some(name) = path.strip_prefix("/downloads/") {
        if !matches!(
            name,
            "MyChat-macOS-arm64.dmg"
                | "MyChat-macOS-arm64.zip"
                | "MyChat-Windows-x64.zip"
                | "MyChat-Setup-x64.exe"
                | "SHA256SUMS"
                | "MyChat-macOS-arm64.zip.sig"
                | "MyChat-Setup-x64.exe.sig"
        ) {
            return Err(missing());
        }
        let file = PathBuf::from(downloads.ok_or_else(missing)?).join(name);
        let mut r = ServeFile::new(file)
            .oneshot(req)
            .await
            .unwrap()
            .into_response();
        if r.status() == 404 {
            return Err(missing());
        }
        r.headers_mut().insert(
            header::CONTENT_TYPE,
            "application/octet-stream".parse().unwrap(),
        );
        r.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{name}\"").parse().unwrap(),
        );
        return Ok(r);
    }
    let path = match path {
        "/" | "/login" => "/index.html",
        "/download" => "/download.html",
        "/deploy" => "/deploy.html",
        _ => path,
    };
    let bytes = asset(path).ok_or_else(missing)?;
    if matches!(path, "/index.html" | "/landing.html" | "/download.html") {
        let mut page = std::str::from_utf8(bytes).map_err(internal)?.replace(
            "<head>",
            &format!("<head><meta name=\"mychat-version\" content=\"{VERSION}\">"),
        );
        if downloads.is_none() {
            page = page.replace("<body>", "<body data-web-only=\"true\">");
        }
        return Ok(axum::response::Html(page).into_response());
    }
    Ok((
        [(
            header::CONTENT_TYPE,
            mime_guess::from_path(path)
                .first_or_octet_stream()
                .to_string(),
        )],
        bytes,
    )
        .into_response())
}
