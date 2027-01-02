use super::*;
use data_encoding::BASE32_NOPAD;
use std::net::IpAddr;
use subtle::ConstantTimeEq;
use totp_rs::{Algorithm, TOTP};
mod security;
pub(crate) use security::Mailer;

const AGE: i64 = 7 * 24 * 3600;

fn password_hash(password: &str, salt: &str) -> String {
    let mut result = [0; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(password.as_bytes(), salt.as_bytes(), 600_000, &mut result);
    URL_SAFE_NO_PAD.encode(result)
}

fn equal(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

fn verify(rec: &mut Value, code: &str, seconds: i64) -> bool {
    if code.len() != 6 || s(rec, "otp").is_empty() {
        return false;
    }
    let Ok(secret) = BASE32_NOPAD.decode(s(rec, "otp").as_bytes()) else {
        return false;
    };
    let Ok(totp) = TOTP::new(Algorithm::SHA1, 6, 0, 30, secret) else {
        return false;
    };
    let current = seconds / 30;
    for step in [current, current - 1, current + 1] {
        if equal(&totp.generate((step * 30) as u64), code) {
            if step <= rec["last"].as_i64().unwrap_or_default() {
                return false;
            }
            rec["last"] = json!(step);
            return true;
        }
    }
    false
}

fn consume(rec: &mut Value, code: &str) -> bool {
    if code.len() < 20 {
        return false;
    }
    let hash = digest(code.trim());
    let Some(codes) = rec.get_mut("codes").and_then(Value::as_array_mut) else {
        return false;
    };
    let Some(i) = codes
        .iter()
        .position(|v| equal(v.as_str().unwrap_or_default(), &hash))
    else {
        return false;
    };
    codes.remove(i);
    true
}

fn device_name(agent: &str) -> String {
    if agent.contains("MyChatMac/") {
        return "MyChat · macOS".into();
    }
    if agent.contains("MyChatWindows/") {
        return "MyChat · Windows".into();
    }
    let browser = [
        ("Edg/", "Edge"),
        ("Firefox/", "Firefox"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find(|(marker, _)| agent.contains(*marker))
    .map_or("浏览器", |(_, name)| name);
    match ["iPad", "iPhone", "Android", "Macintosh", "Windows", "Linux"]
        .into_iter()
        .find(|os| agent.contains(*os))
    {
        Some(os) => format!("{browser} · {os}"),
        None => browser.to_owned(),
    }
}

impl App {
    pub(crate) fn valid_session(&self, uid: &str, session: &str) -> bool {
        self.db["deleteAfter"][uid].is_null() && self.authenticated(uid, session)
    }

    pub(crate) fn authenticated(&self, uid: &str, session: &str) -> bool {
        self.db["sessions"][session].as_str() == Some(uid)
            && self.db["cloud"]["Expires"][session]
                .as_i64()
                .unwrap_or_default()
                > now() / 1000
            && user(&self.db, uid).is_some_and(|i| self.db["users"][i]["blocked"] != true)
            && !self.in_maintenance(uid)
    }

    pub(crate) fn expire_device(&mut self, session: &str) {
        for k in ["push", "devices", "sessions"] {
            if let Some(map) = self.db[k].as_object_mut() {
                map.remove(session);
            }
        }
        if let Some(map) = self.db["cloud"]["Expires"].as_object_mut() {
            map.remove(session);
        }
    }

    pub(crate) fn auth(
        app: &Shared,
        action: &str,
        session: Option<&str>,
        p: &Value,
        headers: &axum::http::HeaderMap,
        ip: &str,
    ) -> ApiResult<(Value, Option<String>)> {
        static HASHING: Mutex<()> = Mutex::new(());
        let mut state = app.lock().unwrap();
        let (cookie, secure) = if state.dev {
            ("mychat-test", "")
        } else {
            ("__Host-mychat", "; Secure")
        };
        let attrs = format!("Path=/; HttpOnly; SameSite=Strict{secure}");
        if action == "logout" {
            if let Some(session) = session {
                state.expire_device(session);
                state.save()?;
            }
            return Ok((json!({}), Some(format!("{cookie}=; Max-Age=0; {attrs}"))));
        }
        let handle = s(p, "handle").trim().to_lowercase();
        let name = s(p, "name").trim();
        let password = s(p, "password");
        if !(3..=24).contains(&handle.len())
            || !handle.as_bytes()[0].is_ascii_lowercase()
            || !handle
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            || action != "requestEmailReset"
                && (password.len() > 256 || password.chars().count() < 10)
            || !valid(name, 40)
            || name.contains(['\r', '\n'])
        {
            return Err(err(
                400,
                "账号需以字母开头，共 3–24 位。密码至少 10 位，昵称最多 40 字。",
            ));
        }
        let forwarded = headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').next())
            .map(str::trim)
            .filter(|_| !state.dev)
            .and_then(|v| {
                v.parse::<IpAddr>()
                    .ok()
                    .or_else(|| v.parse::<SocketAddr>().ok().map(|a| a.ip()))
            })
            .map(|a| a.to_string());
        let ip = forwarded.as_deref().unwrap_or(ip);
        state.limit(&format!("ip:{ip}"), 30, 600)?;
        if action == "requestEmailReset" {
            state.request_email_reset(&handle, s(p, "email"), ip)?;
            return Ok((json!({"ok":true}), None));
        }
        state.limit(&format!("user:{handle}"), 12, 600)?;
        if action == "register" {
            state.limit(&format!("reg:{ip}"), 10, 3600)?;
        }

        let _permit = HASHING
            .try_lock()
            .map_err(|_| err(429, "登录服务忙，请稍后再试"))?;
        let login = &state.db["cloud"]["Logins"][&handle];
        let exists = !login.is_null();
        let (uid, salt) = if exists {
            (s(login, "UID").to_owned(), s(login, "Salt").to_owned())
        } else {
            (format!("u_{}", key()), key())
        };
        drop(state);
        let hash = password_hash(password, &salt);
        let mut state = app.lock().unwrap();
        let maintenance = || err(503, "服务器维护中，请稍后重试");
        if state.in_maintenance(&uid) || action == "register" && state.maintenance() {
            return Err(maintenance());
        }
        let logins = &state.db["cloud"]["Logins"];
        let login = &logins[&handle];
        let active = exists
            && s(login, "UID") == uid
            && s(login, "Salt") == salt
            && user(&state.db, &uid).is_some_and(|i| {
                let u = &state.db["users"][i];
                u["blocked"] != true && u["deleted"] != true
            })
            && state.db["deleteAfter"][&uid]
                .as_i64()
                .is_none_or(|at| at > now());
        let seconds = now() / 1000;
        match action {
            "emailReset" => {
                if !active || state.mailer.is_none() || !state.db["deleteAfter"][&uid].is_null() {
                    return Err(err(401, "账号、邮箱验证码或动态验证码无效"));
                }
                security::recover_by_email(&mut state.db["security"][&uid], p, seconds)?;
                state.db["cloud"]["Logins"][&handle]["Hash"] = json!(hash);
            }
            "reset" => {
                if !active
                    || !state.db["deleteAfter"][&uid].is_null()
                    || !state.db["security"]
                        .get_mut(&uid)
                        .is_some_and(|rec| consume(rec, s(p, "recovery")))
                {
                    return Err(if state.maintenance() {
                        maintenance()
                    } else {
                        err(401, "账号或恢复码无效")
                    });
                }
                state.db["cloud"]["Logins"][&handle]["Hash"] = json!(hash);
                let rec = &mut state.db["security"][&uid];
                for k in [
                    "otp",
                    "last",
                    "codes",
                    "pending",
                    "until",
                    "emailReset",
                    "bindEmail",
                ] {
                    rec.as_object_mut().unwrap().remove(k);
                }
            }
            "register" => {
                let invitation = state.check_registration(s(p, "invitecode"))?;
                if exists {
                    return Err(err(409, "该账号已被注册"));
                }
                if logins.as_object().is_some_and(|map| map.len() >= 500) {
                    return Err(err(503, "当前注册人数已达上限"));
                }
                state.db["cloud"]["Logins"][&handle] = json!({"UID":uid,"Salt":salt,"Hash":hash});
                let users = state.db["users"]
                    .as_array_mut()
                    .ok_or_else(|| err(500, "账号数据无效"))?;
                let avatar = format!("p{}", users.len() % 50 + 1);
                users.push(json!({"id":uid,"handle":handle,"name":if name.is_empty(){handle.as_str()}else{name},
                    "avatar":avatar,"bio":"","region":"","gender":"","online":false,"callable":false}));
                make_chat(&mut state.db, vec![uid.clone()], "");
                if let Some(index) = invitation {
                    state.redeem_invitation(&uid, index);
                }
            }
            "login" => {
                if !active || !equal(s(login, "Hash"), &hash) {
                    return Err(if state.maintenance() {
                        maintenance()
                    } else {
                        err(401, "账号或密码错误")
                    });
                }
                if !s(&state.db["security"][&uid], "otp").is_empty() {
                    let rec = &mut state.db["security"][&uid];
                    let code = s(p, "code");
                    if !verify(rec, code, seconds) && !consume(rec, code) {
                        return Err(err(401, "请输入有效的动态验证码或恢复码"));
                    }
                }
            }
            _ => return Err(err(404, "未知操作")),
        }
        let mut expired: Vec<_> = state.db["cloud"]["Expires"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, v)| v.as_i64().unwrap_or_default() <= seconds)
            .map(|(k, _)| k.clone())
            .collect();
        if matches!(action, "reset" | "emailReset") {
            expired.extend(
                state.db["sessions"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, v)| v.as_str() == Some(uid.as_str()))
                    .map(|(k, _)| k.clone()),
            );
        }
        for id in expired {
            state.expire_device(&id);
        }
        let token = key();
        let id = digest(&token);
        let agent = headers
            .get("user-agent")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        state.db["sessions"][&id] = json!(uid);
        state.db["cloud"]["Expires"][&id] = json!(seconds + AGE);
        let device = device_name(agent);
        state.db["devices"][&id] = json!({"name":device,"created":seconds*1000});
        state.touch_session(&uid, &id);
        state.record_login(&uid, action, &device, ip);
        state.save()?;
        Ok((
            json!({"ok":true}),
            Some(format!("{cookie}={token}; Max-Age={AGE}; {attrs}")),
        ))
    }

    fn devices(&mut self, uid: &str, session: &str, action: &str, id: &str) -> ApiResult<Value> {
        let mut items = vec![];
        let mut other = None;
        let seconds = now() / 1000;
        for (k, owner) in self.db["sessions"].as_object().into_iter().flatten() {
            let expiry = self.db["cloud"]["Expires"][k].as_i64().unwrap_or_default();
            if owner != uid || expiry <= seconds {
                continue;
            }
            let device_id = digest(&format!("device/{k}"));
            if action == "signoutDevice" {
                if k != session && device_id == id {
                    other = Some(k.clone());
                    break;
                }
                continue;
            }
            let info = &self.db["devices"][k];
            items.push(json!({"id":device_id,"current":k==session,"until":expiry*1000,
                "name":info["name"].as_str().unwrap_or("旧版登录"),"created":info["created"].as_i64().unwrap_or_default()}));
        }
        if action == "signoutDevice" {
            self.expire_device(&other.ok_or_else(|| err(400, "请选择其他已登录的设备"))?);
            self.save()?;
            return Ok(json!({}));
        }
        items.sort_by_key(|d| std::cmp::Reverse((d["current"] == true, d["created"].as_i64())));
        Ok(json!({"items":items}))
    }

    fn security_info(&self, uid: &str, p: &Value) -> Value {
        let security = &self.db["security"];
        let mut keys = json!({});
        let mut visible = std::collections::HashSet::new();
        for c in arr(&self.db["chats"]) {
            let members = arr(&c["members"]);
            if members.iter().any(|v| v == uid) {
                visible.extend(members.iter().filter_map(Value::as_str));
            }
        }
        for (peer, rec) in security.as_object().into_iter().flatten() {
            if !s(rec, "public").is_empty()
                && (friends(&self.db, uid, peer) || visible.contains(peer.as_str()))
            {
                keys[peer] = rec["public"].clone();
            }
        }
        if let Some(i) = chat(&self.db, uid, s(p, "chat"))
            && let Some(msg) = arr(&self.db["chats"][i]["messages"])
                .iter()
                .find(|m| s(m, "id") == s(p, "id") && m["kind"] == "sealed" && m["revoked"] != true)
        {
            let from = s(msg, "from");
            keys[from] = json!(s(&security[from], "public"));
        }
        json!({"keys":keys,"otp":!s(&security[uid],"otp").is_empty(),"codes":arr(&security[uid]["codes"]).len()})
    }

    pub(crate) fn reauthenticate(&mut self, uid: &str, p: &Value) -> ApiResult<()> {
        self.limit(&format!("security:{uid}"), 12, 600)?;
        let i = user(&self.db, uid).ok_or_else(|| err(401, "登录已失效，请重新登录"))?;
        let profile = &self.db["users"][i];
        let login = &self.db["cloud"]["Logins"][s(profile, "handle")];
        let password = s(p, "password");
        if profile["blocked"] == true
            || profile["deleted"] == true
            || p.get("actor").is_some_and(|actor| actor != uid)
            || s(login, "UID") != uid
            || password.is_empty()
            || password.len() > 256
            || !equal(&password_hash(password, s(login, "Salt")), s(login, "Hash"))
        {
            return Err(err(400, "请核对当前密码"));
        }
        if !s(&self.db["security"][uid], "otp").is_empty() {
            if !verify(&mut self.db["security"][uid], s(p, "code"), now() / 1000) {
                return Err(err(400, "需要新的动态验证码"));
            }
            // Read-only operations (e.g. export) must also persist the consumed step.
            self.save()?;
        }
        Ok(())
    }

    pub(crate) fn account(
        &mut self,
        action: &str,
        uid: &str,
        session: &str,
        p: &Value,
    ) -> ApiResult<Value> {
        match action {
            "security" => return Ok(self.security_info(uid, p)),
            "devices" | "signoutDevice" => return self.devices(uid, session, action, s(p, "id")),
            "registerKey" | "securitySetup" | "setOTP" | "recoveryCodes" | "disableOTP" => {}
            _ => return Err(err(404, "未知操作")),
        }
        if uid != s(p, "actor") {
            return Err(err(403, "账号已改变"));
        }
        self.reauthenticate(uid, p)?;
        let i = user(&self.db, uid).ok_or_else(|| err(401, "登录已失效，请重新登录"))?;
        let handle = s(&self.db["users"][i], "handle");
        let mut rec = self.db["security"][uid].clone();
        let code = s(p, "code");
        let seconds = now() / 1000;
        let enabled = !s(&rec, "otp").is_empty();
        let mut result = json!({});
        match action {
            "registerKey" => {
                let text = s(p, "text");
                if !s(&rec, "public").is_empty()
                    || !text.starts_with("-----BEGIN PGP PUBLIC KEY BLOCK-----")
                    || text.len() > 4096
                    || text.contains("PRIVATE")
                {
                    return Err(err(400, "身份已存在或公钥无效"));
                }
                rec["public"] = json!(text);
            }
            "securitySetup" => {
                if enabled {
                    return Err(err(400, "已启用"));
                }
                let secret = BASE32_NOPAD.encode(&rand::random::<[u8; 20]>());
                rec["pending"] = json!(secret);
                rec["until"] = json!(seconds + 600);
                result = json!({"secret":secret,"url":format!("otpauth://totp/MyChat:{handle}?issuer=MyChat&secret={secret}&period=30&digits=6&algorithm=SHA1")});
            }
            "setOTP" | "recoveryCodes" => {
                if action == "setOTP" {
                    if enabled
                        || s(&rec, "pending").is_empty()
                        || rec["until"].as_i64().unwrap_or_default() < seconds
                    {
                        return Err(err(400, "请重新设置"));
                    }
                    rec["otp"] = rec["pending"].take();
                    if !verify(&mut rec, code, seconds) {
                        return Err(err(400, "验证码错误"));
                    }
                    rec["pending"] = json!("");
                }
                let codes: Vec<_> = (0..6).map(|_| key()).collect();
                rec["codes"] = json!(codes.iter().map(|c| digest(c)).collect::<Vec<_>>());
                result = json!({"codes":codes});
            }
            "disableOTP" => {
                rec["otp"] = json!("");
                rec["pending"] = json!("");
                rec["last"] = json!(0);
            }
            _ => unreachable!(),
        }
        if matches!(action, "setOTP" | "disableOTP") {
            rec["bindEmail"] = Value::Null;
            rec["emailReset"] = Value::Null;
        }
        self.db["security"][uid] = rec;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn otp_allows_one_step_of_skew_but_not_replay() {
        let mut rec = json!({"otp": BASE32_NOPAD.encode(b"12345678901234567890")});
        // RFC 6238, SHA-1 at 59 seconds, truncated to six digits.
        assert!(!verify(&mut rec, "287082", 90));
        assert!(verify(&mut rec, "287082", 60));
        assert!(!verify(&mut rec, "287082", 59));
    }

    #[test]
    fn recovery_codes_are_single_use() {
        let code = key();
        let mut rec = json!({"codes":[digest(&code),digest(&key())]});
        assert!(consume(&mut rec, &format!(" {code} ")));
        assert!(!consume(&mut rec, &code));
        assert_eq!(arr(&rec["codes"]).len(), 1);
    }
}
