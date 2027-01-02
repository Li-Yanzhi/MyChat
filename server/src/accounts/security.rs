use super::*;
use lettre::{
    Address, Message, SmtpTransport, Transport, message::Mailbox,
    transport::smtp::authentication::Credentials,
};
use std::sync::mpsc::{SyncSender, sync_channel};

const MAIL_TTL: i64 = 600;

pub(crate) struct Mailer {
    from: Mailbox,
    queue: SyncSender<(i64, Message)>,
}

fn address(value: &str) -> ApiResult<Address> {
    let invalid = || err(400, "请输入有效的邮箱地址");
    if value.len() > 254 || !value.is_ascii() || value.bytes().any(|b| b <= b' ' || b == 127) {
        return Err(invalid());
    }
    value.parse().map_err(|_| invalid())
}

impl Mailer {
    pub(crate) fn from_env() -> anyhow::Result<Option<Self>> {
        let setting = |name: &str| env::var(format!("MYCHAT_SMTP_{name}")).unwrap_or_default();
        let host = setting("HOST");
        if host.is_empty() {
            return Ok(None);
        }
        let from =
            address(&setting("FROM")).map_err(|_| anyhow::anyhow!("MYCHAT_SMTP_FROM 无效"))?;
        let mut builder = match setting("TLS").as_str() {
            "" | "implicit" => SmtpTransport::relay(&host)?,
            "starttls" => SmtpTransport::starttls_relay(&host)?,
            _ => anyhow::bail!("MYCHAT_SMTP_TLS 只能设置为 implicit 或 starttls"),
        };
        let port = setting("PORT");
        if !port.is_empty() {
            builder = builder.port(
                port.parse::<u16>()
                    .ok()
                    .filter(|p| *p > 0)
                    .ok_or_else(|| anyhow::anyhow!("MYCHAT_SMTP_PORT 无效"))?,
            );
        }
        let username = setting("USERNAME");
        let password = setting("PASSWORD");
        anyhow::ensure!(
            username.is_empty() == password.is_empty(),
            "请同时配置 MYCHAT_SMTP_USERNAME 和 MYCHAT_SMTP_PASSWORD"
        );
        if !username.is_empty() {
            builder = builder.credentials(Credentials::new(username, password));
        }
        let transport = builder.timeout(Some(Duration::from_secs(15))).build();
        // No DNS or SMTP I/O while holding the application mutex.
        let (queue, receiver) = sync_channel::<(i64, Message)>(32);
        std::thread::Builder::new()
            .name("mychat-mail".into())
            .spawn(move || {
                for (expires, message) in receiver {
                    if expires > now() / 1000 && transport.send(&message).is_err() {
                        eprintln!("MyChat: 邮件发送失败，请检查 SMTP 配置");
                    }
                }
            })?;
        Ok(Some(Self {
            from: from.into(),
            queue,
        }))
    }

    fn send(&self, to: Address, subject: &str, body: String) -> ApiResult<()> {
        let unavailable = || err(503, "暂时无法发送邮件，请稍后再试");
        let message = Message::builder()
            .from(self.from.clone())
            .to(to.into())
            .subject(subject)
            .body(body)
            .map_err(|_| unavailable())?;
        self.queue
            .try_send((now() / 1000 + MAIL_TTL, message))
            .map_err(|_| unavailable())
    }

    fn challenge(&self, to: Address, purpose: &str) -> ApiResult<Value> {
        let token = key();
        self.send(to, purpose, format!(
            "{purpose}\n\n{token}\n\n10 分钟内有效。请勿转发。若非本人操作，请忽略。\nExpires in 10 minutes. Do not share this code. Ignore this email if you did not request it."
        ))?;
        Ok(json!({"hash":digest(&token),"until":now()/1000 + MAIL_TTL}))
    }
}

fn matches_challenge(challenge: &Value, p: &Value, seconds: i64) -> bool {
    let token = s(p, "emailcode").trim();
    token.len() == 32
        && challenge["until"].as_i64().unwrap_or_default() > seconds
        && equal(s(challenge, "hash"), &digest(token))
}

fn confirm_email(rec: &mut Value, session: &str, p: &Value, seconds: i64) -> ApiResult<()> {
    let pending = &rec["bindEmail"];
    if pending["session"] != session || !matches_challenge(pending, p, seconds) {
        return Err(err(400, "邮箱验证码无效或已过期"));
    }
    rec["email"] = pending["email"].clone();
    rec["bindEmail"] = Value::Null;
    rec["emailReset"] = Value::Null;
    Ok(())
}

pub(super) fn recover_by_email(rec: &mut Value, p: &Value, seconds: i64) -> ApiResult<()> {
    if s(rec, "email").is_empty()
        || !matches_challenge(&rec["emailReset"], p, seconds)
        || !s(rec, "otp").is_empty() && !verify(rec, s(p, "code"), seconds)
    {
        return Err(err(401, "账号、邮箱验证码或动态验证码无效"));
    }
    clear_pending(rec);
    Ok(())
}

fn clear_pending(rec: &mut Value) {
    if let Some(fields) = rec.as_object_mut() {
        for key in ["emailReset", "bindEmail", "pending", "until"] {
            fields.remove(key);
        }
    }
}

fn network(ip: &str) -> String {
    match ip.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(IpAddr::V4(addr)) => {
            let [a, b, c, _] = addr.octets();
            format!("{a}.{b}.{c}.0/24")
        }
        Ok(IpAddr::V6(addr)) => {
            let [a, b, c, ..] = addr.segments();
            format!("{a:x}:{b:x}:{c:x}::/48")
        }
        _ => String::new(),
    }
}

fn log_entry(rec: &mut Value, action: &str, device: &str, ip: &str) -> bool {
    let network = network(ip);
    let mut history = arr(&rec["history"]).to_vec();
    let unusual = matches!(action, "emailReset" | "reset")
        || !history.is_empty()
            && !history
                .iter()
                .any(|h| h["device"] == device && h["network"] == network);
    history.truncate(19);
    history.insert(
        0,
        json!({"at":now(),"device":device,"network":network,"action":action,"unusual":unusual}),
    );
    rec["history"] = Value::Array(history);
    if unusual {
        rec["alert"] = json!(key());
    }
    unusual
}

impl App {
    pub(crate) fn expire_email_challenges(&mut self, time: i64) -> ApiResult<()> {
        let mut changed = false;
        for rec in self.db["security"].as_object_mut().unwrap().values_mut() {
            for purpose in ["bindEmail", "emailReset"] {
                if rec[purpose]["until"]
                    .as_i64()
                    .is_some_and(|until| until <= time / 1000)
                {
                    rec.as_object_mut().unwrap().remove(purpose);
                    changed = true;
                }
            }
        }
        if changed {
            self.save()?;
        }
        Ok(())
    }

    pub(super) fn record_login(&mut self, uid: &str, action: &str, device: &str, ip: &str) {
        if log_entry(&mut self.db["security"][uid], action, device, ip)
            && let Some(mailer) = &self.mailer
            && let Ok(to) = address(s(&self.db["security"][uid], "email"))
        {
            let body = format!(
                "检测到新设备、网段或密码重设。若非本人，请立即修改密码并检查登录设备。\nNew device, network or password reset. If this wasn't you, change your password and review your devices now.\n\n{device} · {}",
                network(ip)
            );
            if mailer
                .send(to, "MyChat 登录提醒 / Sign-in alert", body)
                .is_err()
            {
                eprintln!("MyChat: 登录提醒邮件入队失败");
            }
        }
    }

    pub(super) fn request_email_reset(
        &mut self,
        handle: &str,
        email: &str,
        ip: &str,
    ) -> ApiResult<()> {
        self.limit(&format!("reset-ip:{ip}"), 8, 3600)?;
        self.limit(&format!("reset:{handle}"), 3, 3600)?;
        let mailer = self
            .mailer
            .as_ref()
            .ok_or_else(|| err(503, "服务器未启用邮箱服务"))?;
        let uid = s(&self.db["cloud"]["Logins"][handle], "UID").to_owned();
        let bound = s(&self.db["security"][&uid], "email");
        // Do not disclose account existence, binding, eligibility or queue status.
        if equal(bound, email.trim())
            && let Ok(to) = address(bound)
            && self.db["deleteAfter"][&uid].is_null()
            && !self.in_maintenance(&uid)
            && user(&self.db, &uid).is_some_and(|i| {
                let profile = &self.db["users"][i];
                profile["blocked"] != true && profile["deleted"] != true
            })
            && let Ok(challenge) = mailer.challenge(to, "MyChat 密码重设 / Password reset")
        {
            self.db["security"][&uid]["emailReset"] = challenge;
            self.save()?;
        }
        Ok(())
    }

    // Keep the original session lifetime as a hard ceiling. Polls never renew this lease.
    pub(super) fn touch_session(&mut self, uid: &str, session: &str) -> i64 {
        let seconds = self.db["security"][uid]["lockSeconds"]
            .as_i64()
            .unwrap_or_default();
        let expiry = self.db["cloud"]["Expires"][session]
            .as_i64()
            .unwrap_or_default();
        let hard = self.db["devices"][session]["absoluteExpiry"]
            .as_i64()
            .unwrap_or(expiry);
        let time = now() / 1000;
        let until = if expiry <= time || hard <= time {
            return 0;
        } else if seconds > 0 {
            self.db["devices"][session]["absoluteExpiry"] = json!(hard);
            hard.min(time + seconds)
        } else {
            if let Some(device) = self.db["devices"][session].as_object_mut() {
                device.remove("absoluteExpiry");
            }
            hard
        };
        self.db["cloud"]["Expires"][session] = json!(until);
        until - time
    }

    pub(crate) fn account_security(
        &mut self,
        action: &str,
        uid: &str,
        session: &str,
        p: &Value,
    ) -> ApiResult<Value> {
        let rec = &self.db["security"][uid];
        match action {
            "accountSecurity" => {
                let masked = s(rec, "email").split_once('@').map(|(user, host)| {
                    format!("{}***@{host}", user.chars().next().unwrap_or('*'))
                });
                return Ok(
                    json!({"smtp":self.mailer.is_some(),"email":masked,"otp":!s(rec,"otp").is_empty(),
                    "history":arr(&rec["history"]),"alert":rec["alert"],"lockSeconds":rec["lockSeconds"]}),
                );
            }
            "activity" => return Ok(json!({"remaining":self.touch_session(uid, session)})),
            "ackLoginAlert" => {
                if rec["alert"].is_string() && rec["alert"] == p["id"] {
                    self.db["security"][uid]["alert"] = Value::Null;
                    self.save()?;
                }
                return Ok(json!({}));
            }
            "verifyEmail" => {
                self.limit(&format!("verify:{uid}"), 10, 600)?;
                if self.mailer.is_none() {
                    return Err(err(503, "服务器未启用邮箱服务"));
                }
                confirm_email(&mut self.db["security"][uid], session, p, now() / 1000)?;
                self.save()?;
                return Ok(json!({}));
            }
            _ => {}
        }
        self.reauthenticate(uid, p)?;
        match action {
            "reauthenticate" => return Ok(json!({})),
            "bindEmail" => {
                let email = s(p, "email").trim();
                let to = address(email)?;
                self.limit(&format!("bind:{uid}"), 4, 3600)?;
                self.limit(
                    &format!("mail:{}", digest(&email.to_ascii_lowercase())),
                    6,
                    3600,
                )?;
                let mailer = self
                    .mailer
                    .as_ref()
                    .ok_or_else(|| err(503, "服务器未启用邮箱服务"))?;
                let mut pending = mailer.challenge(to, "MyChat 绑定邮箱 / Verify email")?;
                pending["session"] = json!(session);
                pending["email"] = json!(email);
                self.db["security"][uid]["bindEmail"] = pending;
            }
            "unbindEmail" => {
                for k in ["email", "bindEmail", "emailReset"] {
                    self.db["security"][uid][k] = Value::Null;
                }
            }
            "changePassword" => {
                let new = s(p, "newpassword");
                if new.len() > 256 || new.chars().count() < 10 || new == s(p, "password") {
                    return Err(err(400, "新密码至少 10 位，且不能与原密码相同"));
                }
                let profile =
                    user(&self.db, uid).ok_or_else(|| err(401, "登录已失效，请重新登录"))?;
                let handle = s(&self.db["users"][profile], "handle").to_owned();
                let salt = key();
                self.db["cloud"]["Logins"][handle] =
                    json!({"UID":uid,"Hash":password_hash(new,&salt),"Salt":salt});
                clear_pending(&mut self.db["security"][uid]);
                let others: Vec<_> = self.db["sessions"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(k, v)| *k != session && *v == uid)
                    .map(|(k, _)| k.clone())
                    .collect();
                for id in others {
                    self.expire_device(&id);
                }
            }
            "autoLock" => {
                if !matches!(p["seconds"].as_i64(), Some(0 | 60 | 300 | 900 | 3600)) {
                    return Err(err(400, "自动锁定时间无效"));
                }
                self.db["security"][uid]["lockSeconds"] = p["seconds"].clone();
                let devices: Vec<_> = self.db["sessions"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, v)| *v == uid)
                    .map(|(k, _)| k.clone())
                    .collect();
                for id in devices {
                    self.touch_session(uid, &id);
                }
            }
            _ => return Err(err(404, "未知操作")),
        }
        self.save()?;
        Ok(json!({}))
    }
}

#[cfg(test)]
mod tests;
