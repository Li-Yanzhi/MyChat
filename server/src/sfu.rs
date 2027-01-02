use super::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use hmac::{Hmac, Mac};
use std::collections::HashSet;
use tokio::{sync::mpsc, time::timeout};

const CAPACITY: usize = 50;
const WAIT: Duration = Duration::from_secs(6);

struct Config {
    url: String,
    rpc: String,
    issuer: String,
    secret: String,
    client: reqwest::Client,
}

impl Config {
    fn new(url: &str, issuer: String, secret: String, dev: bool) -> anyhow::Result<Self> {
        let parsed = reqwest::Url::parse(url)?;
        let local = dev && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        anyhow::ensure!(
            (parsed.scheme() == "wss" || (local && parsed.scheme() == "ws"))
                && parsed.host_str().is_some()
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.path() == "/"
                && parsed.query().is_none()
                && parsed.fragment().is_none()
                && !issuer.trim().is_empty()
                && (secret.len() >= 32 || (local && !secret.is_empty())),
            "Invalid LiveKit origin or credentials"
        );
        let url = parsed.origin().ascii_serialization();
        Ok(Self {
            rpc: url.replacen("ws", "http", 1),
            url,
            issuer,
            secret,
            client: reqwest::Client::builder()
                .timeout(WAIT)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }

    fn token(&self, room: &str, participant: Option<&str>) -> String {
        let at = now() / 1000;
        let mut claims = json!({"iss":self.issuer,"nbf":at-5,"exp":at+60});
        if let Some(id) = participant {
            claims["sub"] = json!(id);
            claims["video"] = json!({"room":room,"roomJoin":true,"canPublish":true,
                "canSubscribe":true,"canPublishData":false,"canUpdateOwnMetadata":false});
        } else {
            claims["video"] = json!({"room":room,"roomAdmin":true,"roomCreate":true});
        }
        let encode = |v: Value| URL_SAFE_NO_PAD.encode(v.to_string());
        let body = format!(
            "{}.{}",
            encode(json!({"alg":"HS256","typ":"JWT"})),
            encode(claims)
        );
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).unwrap();
        mac.update(body.as_bytes());
        format!(
            "{body}.{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        )
    }

    fn cleanup(self: &Arc<Self>, room: &str, id: Option<&str>) {
        let (method, params) = match id {
            Some(id) => ("RemoveParticipant", json!({"room":room,"identity":id})),
            None => ("DeleteRoom", json!({"room":room})),
        };
        let request = self
            .client
            .post(format!("{}/twirp/livekit.RoomService/{method}", self.rpc))
            .bearer_auth(self.token(room, None))
            .header("content-type", "application/json")
            .body(params.to_string());
        tokio::spawn(async move {
            if !request
                .send()
                .await
                .is_ok_and(|r| r.status().is_success() || r.status() == 404)
            {
                eprintln!("LiveKit {method} failed");
            }
        });
    }
}

#[derive(Default)]
pub(crate) struct Meetings {
    config: Option<Arc<Config>>,
    rooms: HashMap<String, Room>,
}

impl Meetings {
    pub fn from_env(dev: bool) -> anyhow::Result<Self> {
        let mut meetings = Self::default();
        if let Ok(url) = env::var("MYCHAT_LIVEKIT_URL") {
            meetings.config = Some(Arc::new(Config::new(
                &url,
                env::var("LIVEKIT_API_KEY")?,
                env::var("LIVEKIT_API_SECRET")?,
                dev,
            )?));
        }
        Ok(meetings)
    }

    pub fn origins(&self) -> String {
        self.config
            .as_ref()
            .map_or_else(String::new, |c| format!(" {} {}", c.url, c.rpc))
    }
}

struct Member {
    uid: String,
    name: String,
    output: mpsc::Sender<String>,
    lagging: Arc<std::sync::atomic::AtomicBool>,
    ready: bool,
    hand: bool,
    record: bool,
    share: bool,
}

impl Member {
    fn send(&self, data: &str) {
        // A slow consumer must reconnect, never skip an intervening revocation.
        if self.output.try_send(data.to_owned()).is_err() {
            self.lagging
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

struct Room {
    media_id: String,
    host: String,
    members: HashMap<String, Member>,
    banned: HashSet<String>,
    locked: bool,
    revision: u64,
    recording: bool,
}

impl Room {
    fn new(host: String) -> Self {
        Self {
            media_id: key(),
            host,
            members: HashMap::new(),
            banned: HashSet::new(),
            locked: false,
            revision: 0,
            recording: false,
        }
    }

    fn reset(&mut self) {
        self.revision += 1;
        self.recording = false;
        for m in self.members.values_mut() {
            m.record = false;
            m.share = false;
        }
    }

    fn broadcast(&self, data: Value) {
        let text = data.to_string();
        for m in self.members.values() {
            m.send(&text);
        }
    }

    fn state(&self) {
        let members: Vec<_> = self.members.iter().map(|(id, m)| json!({
            "id":id,"name":m.name,"hand":m.hand,"ready":m.ready,"record":m.record,"share":m.share
        })).collect();
        self.broadcast(
            json!({"op":"state","host":self.host,"members":members,"revision":self.revision,
            "locked":self.locked,"recording":self.recording}),
        );
    }

    fn admit(&mut self, id: String, member: Member) -> bool {
        if self.locked
            || self.members.len() >= CAPACITY
            || self.banned.contains(&member.uid)
            || self.members.values().any(|m| m.uid == member.uid)
        {
            return false;
        }
        self.members.insert(id, member);
        self.reset();
        true
    }

    fn command(&mut self, id: &str, cmd: &Value) -> bool {
        let Some(me) = self.members.get_mut(id) else {
            return false;
        };
        if cmd["revision"] != self.revision && s(cmd, "op") != "ready" {
            return false;
        }
        let enabled = cmd["enabled"] == true;
        let host = id == self.host;
        match s(cmd, "op") {
            "ready" => me.ready = true,
            "hand" => me.hand = enabled,
            "lock" if host => self.locked = enabled,
            "record" if me.ready => {
                me.record = enabled;
                if !enabled {
                    self.recording = false;
                }
            }
            "share" if me.ready => me.share = enabled,
            "recording" if host => {
                if enabled && !self.members.values().all(|m| m.ready && m.record) {
                    return false;
                }
                self.recording = enabled;
            }
            "minutes" if host => {
                if !self.members.values().all(|m| m.ready && m.share) {
                    return false;
                }
                self.members[id]
                    .send(&json!({"op":"minutes","revision":self.revision}).to_string());
                return true;
            }
            "caption" if me.ready => {
                let text = s(cmd, "text").trim();
                if text.is_empty() || !valid(text, 500) {
                    return false;
                }
                self.broadcast(
                    json!({"op":"caption","revision":self.revision,"id":id,"text":text}),
                );
                return true;
            }
            _ => return false,
        }
        self.state();
        true
    }
}

struct Seat {
    app: Shared,
    code: String,
    id: String,
    uid: String,
    session: String,
    config: Arc<Config>,
    lagging: Arc<std::sync::atomic::AtomicBool>,
}

impl Seat {
    fn enter(
        app: Shared,
        uid: String,
        session: String,
        hello: Value,
        output: mpsc::Sender<String>,
    ) -> Result<Self, &'static str> {
        let mut a = app.lock().unwrap();
        let config = a.sfu.config.clone().ok_or("disabled")?;
        if !a.valid_session(&uid, &session) || a.in_maintenance(&uid) {
            return Err("denied");
        }
        let index = user(&a.db, &uid).ok_or("denied")?;
        let name = s(&a.db["users"][index], "name").to_owned();
        let id = key();
        let code = match s(&hello, "op") {
            "create" => {
                if a.sfu.rooms.len() >= 256
                    || a.sfu
                        .rooms
                        .values()
                        .any(|r| r.members.get(&r.host).is_some_and(|m| m.uid == uid))
                {
                    return Err("busy");
                }
                let code = key();
                a.sfu.rooms.insert(code.clone(), Room::new(id.clone()));
                code
            }
            "join" => s(&hello, "code").to_owned(),
            _ => return Err("denied"),
        };
        let room = a.sfu.rooms.get_mut(&code).ok_or("denied")?;
        let lagging = Arc::default();
        if !room.admit(
            id.clone(),
            Member {
                uid: uid.clone(),
                name,
                output,
                lagging: Arc::clone(&lagging),
                ready: false,
                hand: false,
                record: false,
                share: false,
            },
        ) {
            return Err("denied");
        }
        room.members[&id].send(
            &json!({"op":"welcome","id":id,"url":config.url,
            "code":if id == room.host { &code } else { "" },
            "token":config.token(&room.media_id, Some(&id))})
            .to_string(),
        );
        room.state();
        drop(a);
        Ok(Self {
            app,
            code,
            id,
            uid,
            session,
            config,
            lagging,
        })
    }

    fn handle(&self, cmd: Option<Value>) -> bool {
        let mut a = self.app.lock().unwrap();
        if !a.valid_session(&self.uid, &self.session) || a.in_maintenance(&self.uid) {
            return false;
        }
        let Some(room) = a.sfu.rooms.get_mut(&self.code) else {
            return false;
        };
        let Some(me) = room.members.get(&self.id) else {
            return false;
        };
        let Some(cmd) = cmd else {
            me.send(r#"{"op":"heartbeat"}"#);
            return true;
        };
        if room.host == self.id && s(&cmd, "op") == "remove" && cmd["revision"] == room.revision {
            let target = s(&cmd, "id");
            if target != self.id
                && let Some(member) = room.members.remove(target)
            {
                room.banned.insert(member.uid);
                room.reset();
                room.state();
                self.config.cleanup(&room.media_id, Some(target));
            }
        } else if !room.command(&self.id, &cmd) {
            room.members[&self.id].send(r#"{"op":"rejected"}"#);
        }
        true
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut a = self.app.lock().unwrap();
        let Some(room) = a.sfu.rooms.get_mut(&self.code) else {
            return;
        };
        if self.id == room.host {
            self.config.cleanup(&room.media_id, None);
            a.sfu.rooms.remove(&self.code);
        } else if room.members.remove(&self.id).is_some() {
            room.reset();
            room.state();
            self.config.cleanup(&room.media_id, Some(&self.id));
        }
    }
}

async fn run(mut socket: WebSocket, app: Shared, uid: String, session: String) {
    let Ok(Some(Ok(Message::Text(text)))) = timeout(WAIT, socket.recv()).await else {
        return;
    };
    let Ok(hello) = serde_json::from_str(&text) else {
        return;
    };
    let (tx, mut rx) = mpsc::channel(128);
    let seat = match Seat::enter(app, uid, session, hello, tx) {
        Ok(seat) => seat,
        Err(reason) => {
            let _ = socket
                .send(Message::Text(
                    json!({"op":"error","reason":reason}).to_string().into(),
                ))
                .await;
            return;
        }
    };
    let mut tick = tokio::time::interval(Duration::from_secs(4));
    let mut last = now();
    let mut count = 0;
    loop {
        if seat.lagging.load(std::sync::atomic::Ordering::Relaxed) {
            break;
        }
        tokio::select! {
            out = rx.recv() => {
                let Some(text) = out else { break };
                if !matches!(timeout(WAIT, socket.send(Message::Text(text.into()))).await,Ok(Ok(()))) { break; }
            }
            _ = tick.tick() => {
                if now() - last > 16_000 || !seat.handle(None) { break; }
                count = 0;
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                count += 1;
                if count > 32 { break; }
                match message {
                    Message::Text(text) if text == "pong" => last = now(),
                    Message::Text(text) => {
                        let Ok(cmd) = serde_json::from_str(&text) else { break };
                        if !seat.handle(Some(cmd)) { break; }
                    }
                    Message::Close(_) | Message::Binary(_) => break,
                    _ => {}
                }
            }
        }
    }
}

pub(crate) fn websocket(
    app: Shared,
    uid: String,
    session: String,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    app.lock().unwrap().limit(&format!("sfu:{uid}"), 20, 60)?;
    Ok(ws
        .max_frame_size(4096)
        .max_message_size(4096)
        .on_upgrade(move |socket| run(socket, app, uid, session)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(uid: &str) -> Member {
        Member {
            uid: uid.into(),
            name: uid.into(),
            output: mpsc::channel(128).0,
            lagging: Arc::default(),
            ready: true,
            hand: false,
            record: false,
            share: false,
        }
    }

    #[test]
    fn consent_is_individual_separate_and_bound_to_membership() {
        let mut room = Room::new("a".into());
        assert!(room.admit("a".into(), member("a")));
        assert!(room.admit("b".into(), member("b")));
        let yes = |op| json!({"op":op,"enabled":true,"revision":2});
        assert!(room.command("a", &yes("record")));
        assert!(!room.command("a", &yes("recording")));
        assert!(room.command("b", &yes("record")));
        assert!(!room.command("b", &yes("recording")));
        assert!(room.command("a", &yes("recording")));
        assert!(!room.command("a", &yes("minutes")));
        assert!(room.command("a", &yes("share")));
        assert!(room.command("b", &yes("share")));
        assert!(room.command("a", &yes("minutes")));
        assert!(!room.command("b", &yes("minutes")));
        assert!(room.command("b", &json!({"op":"record","enabled":false,"revision":2})));
        assert!(!room.recording);
        assert!(room.command("b", &yes("record")));
        assert!(room.command("a", &yes("recording")));
        assert!(room.admit("c".into(), member("c")));
        assert!(!room.recording);
        assert!(room.members.values().all(|m| !m.record && !m.share));
        assert!(!room.command("a", &yes("record")));
    }

    #[test]
    fn admission_enforces_lock_ban_duplicates_and_capacity() {
        let mut room = Room::new("a".into());
        assert!(room.admit("a".into(), member("a")));
        assert!(!room.admit("other".into(), member("a")));
        room.banned.insert("b".into());
        assert!(!room.admit("b".into(), member("b")));
        assert!(room.command("a", &json!({"op":"lock","enabled":true,"revision":1})));
        assert!(!room.admit("c".into(), member("c")));
        room.locked = false;
        for i in 1..50 {
            assert!(room.admit(i.to_string(), member(&i.to_string())));
        }
        assert!(!room.admit("c".into(), member("c")));
    }

    #[test]
    fn guest_token_is_scoped_and_short_lived() {
        let config = Config::new("wss://media.example.org", "test".into(), key(), false).unwrap();
        let jwt = config.token("media", Some("alice"));
        let payload: Value = serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(jwt.split('.').nth(1).unwrap())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(payload["sub"], "alice");
        assert_eq!(payload["video"]["room"], "media");
        assert_eq!(payload["video"]["roomJoin"], true);
        assert!(payload["video"]["roomAdmin"].is_null());
        assert!(payload["video"]["roomRecord"].is_null());
        assert!(payload["exp"].as_i64().unwrap() <= now() / 1000 + 60);
        for url in [
            "ws://media.example.org",
            "wss://example.org/path",
            "wss://a@example.org",
        ] {
            assert!(Config::new(url, "test".into(), key(), false).is_err());
        }
    }
}
