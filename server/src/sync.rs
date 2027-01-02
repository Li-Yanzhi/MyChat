use super::*;
use axum::http::HeaderMap;
use std::fs;

// Validate the original bytes without recursively allocating a 10,000-level Value.
pub(crate) fn valid_prefs(bytes: &[u8]) -> bool {
    let Ok(raw) = serde_json::from_slice::<&serde_json::value::RawValue>(bytes) else {
        return false;
    };
    if !raw.get().starts_with('{') {
        return false;
    }
    let (mut depth, mut quoted, mut escaped) = (0usize, false, false);
    for b in bytes {
        if escaped {
            escaped = false;
            continue;
        }
        match b {
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b'{' | b'[' if !quoted => {
                depth += 1;
                if depth > 10_000 {
                    return false;
                }
            }
            b'}' | b']' if !quoted => depth -= 1,
            _ => (),
        }
    }
    true
}

pub async fn presence(app: Shared) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mut a = app.lock().unwrap();
        let time = now();
        let before = a.last_seen.len();
        a.last_seen.retain(|_, seen| time - *seen <= 45_000);
        if before != a.last_seen.len() {
            a.bump();
        }
        a.expire_calls();
        if let Err(error) = a.expire_email_challenges(time) {
            eprintln!("邮箱验证码清理失败：{}", error.1);
        }
        if let Err(error) = a.cleanup_accounts(time) {
            eprintln!("账号清理失败，将在下次检查时重试：{}", error.1);
        }
        if let Err(error) = a.publish_posts(time) {
            eprintln!("定时动态写入失败，将在下次检查时重试：{}", error.1);
        }
        if let Err(error) = a.run_message_tasks(time) {
            eprintln!("定时任务写入失败，将在下次检查时重试：{}", error.1);
        }
        a.sample_resources();
        if a.next_expiry > 0 && time >= a.next_expiry {
            a.next_expiry = 0;
            a.bump();
        }
    }
}

pub async fn poll(
    app: Shared,
    uid: &str,
    session: &str,
    query: &HashMap<String, String>,
) -> ApiResult<Response> {
    let since = query.get("since").and_then(|v| v.parse().ok()).unwrap_or(0);
    let epoch = query.get("epoch");
    let mut wait = {
        let mut a = app.lock().unwrap();
        if let Some(v) = query.get("callable") {
            a.advertise(uid, v == "1");
        }
        (a.version == since && epoch.is_none_or(|e| e == &a.epoch)).then(|| a.changed.subscribe())
    };
    if let Some(rx) = &mut wait {
        let _ = tokio::time::timeout(Duration::from_secs(15), rx.changed()).await;
    }
    let mut a = app.lock().unwrap();
    if a.in_maintenance(uid) {
        return Err(err(503, "服务器维护中，请稍后重试"));
    }
    if a.authenticated(uid, session)
        && let Some(due) = a.db["deleteAfter"][uid].as_i64()
    {
        return Ok(axum::Json(json!({"deleteAfter":due})).into_response());
    }
    if !a.valid_session(uid, session) {
        return Err(err(401, "登录已失效，请重新登录"));
    }
    let time = now();
    if time >= a.next_message_expiry {
        a.run_message_tasks(time)?;
    }
    if wait.is_some() && since == a.version {
        return Ok(axum::Json(json!({"version":since})).into_response());
    }
    let delta = if epoch == Some(&a.epoch) && since <= a.version {
        since
    } else {
        0
    };
    let bytes = a.state(uid, delta)?;
    Ok((
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        bytes,
    )
        .into_response())
}

impl App {
    pub(crate) fn prefs(&self, uid: &str) -> ApiResult<String> {
        match fs::read_to_string(self.dir.join(format!("prefs-{uid}.json"))) {
            Ok(text) if valid_prefs(text.as_bytes()) => Ok(text),
            Ok(_) => Err(internal("无效的 JSON 对象")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".into()),
            Err(e) => Err(internal(e)),
        }
    }

    pub fn update_prefs(&mut self, uid: &str, h: &HeaderMap, body: &str) -> ApiResult<Value> {
        if !valid_prefs(body.as_bytes()) {
            return Err(err(400, "无效的 JSON 对象或请求参数"));
        }
        let tag = h.get("x-mychat-prefs").filter(|v| !v.is_empty());
        if let Some(tag) = tag {
            if !h.get("x-mychat-actor").is_some_and(|v| v == uid) {
                return Err(err(403, "账号已改变"));
            }
            if tag.as_bytes() != digest(&self.prefs(uid)?).as_bytes() {
                return Err(err(409, "设置已在其他设备更新"));
            }
        }
        storage::replace_file(&self.dir.join(format!("prefs-{uid}.json")), body.as_bytes())
            .map_err(internal)?;
        if tag.is_some() {
            self.bump();
        }
        Ok(json!({"prefsTag":digest(body),"version":self.version}))
    }

    fn state(&mut self, uid: &str, since: i64) -> ApiResult<Vec<u8>> {
        let prefs = self.prefs(uid)?;
        let (wallet, next) = self.wallet(uid, now());
        if next > 0 && (self.next_expiry == 0 || next < self.next_expiry) {
            self.next_expiry = next;
        }
        let mut chats = Vec::new();
        let mut visible = std::collections::HashSet::new();
        for c in arr(&self.db["chats"]) {
            let members = arr(&c["members"]);
            if !members.iter().any(|m| m == uid) {
                continue;
            }
            visible.extend(members.iter().filter_map(Value::as_str));
            let mut receipts = json!({});
            if let Some(entries) = c["receipts"].as_object() {
                for (id, r) in entries {
                    if !members.iter().any(|m| m == id) {
                        continue;
                    }
                    receipts[id] = r.clone();
                    if id != uid && self.db["readPrivate"][id] == true {
                        receipts[id]["read"] = json!(0);
                    }
                }
            }
            let messages = arr(&c["messages"]);
            let mut out = json!({"id":c["id"],"name":s(c,"name"),"notice":s(c,"notice"),"leader":s(c,"leader"),"members":members,"receipts":receipts});
            let count = self.meeting_count(s(c, "id"));
            if count > 0 {
                out["meeting"] = json!(count);
            }
            if since > 0 {
                out["deltaCount"] = json!(messages.len());
            }
            out["messages"] = Value::Array(
                messages
                    .iter()
                    .filter(|m| {
                        since <= 0 || self.modified.get(s(m, "id")).is_some_and(|v| *v > since)
                    })
                    .cloned()
                    .map(|mut m| {
                        if messaging::disappearing(&m) {
                            if m["from"] != uid && !arr(&m["recipients"]).iter().any(|id| id == uid)
                            {
                                return messaging::tombstone(&m);
                            }
                            m.as_object_mut().unwrap().remove("recipients");
                        }
                        storage::compact_message(&mut m);
                        m
                    })
                    .collect(),
            );
            chats.push(out);
        }
        let mut users = Vec::new();
        let mut requests = Vec::new();
        let pending = arr(&self.db["cloud"]["Pending"][uid]);
        for u in arr(&self.db["users"]) {
            let id = s(u, "id");
            if pending.iter().any(|v| v == id) {
                requests.push(json!({"id":id,"name":s(u,"name"),"handle":s(u,"handle"),"avatar":"a1","verification":s(&self.db["greetings"],&format!("{uid}/{id}"))}));
            }
            if !visible.contains(id) && !friends(&self.db, uid, id) {
                continue;
            }
            let online =
                self.last_seen.contains_key(id) && privacy::show_presence(&self.db, uid, id);
            let mut profile = json!({"id":id,"name":s(u,"name"),"handle":s(u,"handle"),"avatar":s(u,"avatar"),"bio":s(u,"bio"),"region":s(u,"region"),"gender":s(u,"gender"),"online":online,"callable":online && self.callable(id)});
            if uid == "owner" && u["blocked"] == true {
                profile["blocked"] = json!(true);
            }
            if u["deleted"] == true {
                profile["deleted"] = json!(true);
            }
            users.push(profile);
        }
        let (posts, scheduled) = social::visible_posts(&self.db, uid);
        let mut state = json!({"epoch":self.epoch,"readPrivate":self.db["readPrivate"][uid]==true,"wallet":wallet,"version":self.version,
            "me":uid,"users":users,"prefsTag":digest(&prefs),"signals":self.signals_for(uid),"requests":requests});
        state["posts"] = Value::Array(posts);
        state["scheduledPosts"] = Value::Array(scheduled);
        state["chats"] = Value::Array(chats);
        let security = &self.db["security"][uid];
        if security["alert"].is_string() {
            state["loginAlert"] = security["alert"].clone();
        }
        if security["lockSeconds"].as_i64().unwrap_or_default() > 0 {
            state["lockSeconds"] = security["lockSeconds"].clone();
        }
        state["serverTime"] = json!(now());
        state["privacy"] = self.db["privacy"][uid].clone();
        state["messageTasks"] = arr(&self.db["messageTasks"])
            .iter()
            .filter(|task| task["owner"] == uid)
            .cloned()
            .collect();
        if let Some(rules) = self.db["retention"].get(uid) {
            state["retention"] = rules.clone();
        }
        state["memeFiles"] = arr(&self.db["memeFiles"][uid])
            .iter()
            .filter_map(|v| {
                let id = v.as_str()?;
                let file = &self.db["files"][id];
                (file["owner"] == uid && file["kind"] == "image")
                    .then(|| json!({"id":id,"name":file["name"]}))
            })
            .collect();
        let mut bytes = serde_json::to_vec(&state).map_err(internal)?;
        // Preserve exact preference bytes and avoid recursion when serializing legacy documents.
        bytes.pop();
        bytes.extend_from_slice(b",\"prefs\":");
        bytes.extend_from_slice(prefs.as_bytes());
        bytes.push(b'}');
        Ok(bytes)
    }
}
