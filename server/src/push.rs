use super::*;
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use reqwest::{Client, StatusCode, Url};
use std::sync::OnceLock;
use tokio::sync::mpsc;

struct Notification {
    session: String,
    device: Value,
    keys: Value,
}

static QUEUE: OnceLock<mpsc::Sender<Notification>> = OnceLock::new();

fn subscription(device: &Value) -> Option<(Url, p256::PublicKey, web_push_native::Auth)> {
    let endpoint = s(device, "endpoint");
    let point = s(&device["keys"], "p256dh");
    let auth = s(&device["keys"], "auth");
    if endpoint.len() > 2048 || point.len() != 87 || auth.len() != 22 {
        return None;
    }
    let url = Url::parse(endpoint).ok()?;
    let host = url.host_str()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !(matches!(
            host,
            "fcm.googleapis.com" | "updates.push.services.mozilla.com" | "web.push.apple.com"
        ) || host.ends_with(".notify.windows.com"))
    {
        return None;
    }
    let point = URL_SAFE_NO_PAD.decode(point).ok()?;
    let auth = URL_SAFE_NO_PAD.decode(auth).ok()?;
    if point.first() != Some(&4) || auth.len() != 16 {
        return None;
    }
    let auth: [u8; 16] = auth.try_into().ok()?;
    Some((
        url,
        p256::PublicKey::from_sec1_bytes(&point).ok()?,
        auth.into(),
    ))
}

fn vapid_keys() -> Value {
    let signing = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
    let public = signing.verifying_key().to_encoded_point(false);
    json!({"Private":URL_SAFE_NO_PAD.encode(signing.to_bytes()),"Public":URL_SAFE_NO_PAD.encode(public.as_bytes())})
}

impl App {
    pub(crate) fn push(
        &mut self,
        action: &str,
        _uid: &str,
        session: &str,
        p: &Value,
    ) -> ApiResult<Value> {
        let device = &p["subscription"];
        match action {
            "subscribe" => {
                if subscription(device).is_none() {
                    return Err(err(400, "当前浏览器的推送服务暂不支持"));
                }
                if let Some(map) = self.db["push"].as_object_mut() {
                    map.retain(|_, other| other["endpoint"] != device["endpoint"]);
                }
                self.db["push"][session] = json!({"endpoint":device["endpoint"],
                    "keys":{"p256dh":device["keys"]["p256dh"],"auth":device["keys"]["auth"]}});
            }
            "unsubscribe" => {
                if let Some(map) = self.db["push"].as_object_mut() {
                    map.remove(session);
                }
            }
            "pushConfig" => {}
            _ => return Err(err(404, "未知操作")),
        }
        let create = self.db["vapid"].is_null();
        if create {
            self.db["vapid"] = vapid_keys();
        }
        if create || action != "pushConfig" {
            self.save()?;
        }
        Ok(
            json!({"public":self.db["vapid"]["Public"],"enabled":!self.db["push"][session].is_null()}),
        )
    }

    pub(crate) fn notify(&self, uid: &str, chat_id: &str) {
        let Some(queue) = QUEUE.get() else {
            return;
        };
        let Some(i) = chat(&self.db, uid, chat_id) else {
            return;
        };
        let members = arr(&self.db["chats"][i]["members"]);
        let keys = &self.db["vapid"];
        if keys.is_null() {
            return;
        }
        for (session, device) in self.db["push"].as_object().into_iter().flatten() {
            let Some(target) = self.db["sessions"][session].as_str() else {
                continue;
            };
            if target == uid
                || !members.iter().any(|v| v == target)
                || !self.valid_session(target, session)
            {
                continue;
            }
            if queue
                .try_send(Notification {
                    session: session.clone(),
                    device: device.clone(),
                    keys: keys.clone(),
                })
                .is_err()
            {
                eprintln!("推送队列已满");
                break;
            }
        }
    }
}

fn request(client: &Client, item: &Notification, host: &str) -> Option<reqwest::RequestBuilder> {
    let (url, point, auth) = subscription(&item.device)?;
    let body = web_push_native::encrypt(b"MyChat".to_vec(), &point, &auth).ok()?;
    let private = URL_SAFE_NO_PAD.decode(s(&item.keys, "Private")).ok()?;
    let signing = SigningKey::from_slice(&private).ok()?;
    let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({"aud":url.origin().ascii_serialization(),"exp":now()/1000+12*3600,"sub":format!("https://{host}")});
    let data = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let sig: Signature = signing.sign(data.as_bytes());
    let auth = format!(
        "vapid t={data}.{}, k={}",
        URL_SAFE_NO_PAD.encode(sig.to_bytes()),
        s(&item.keys, "Public")
    );
    Some(
        client
            .post(url)
            .header("Authorization", auth)
            .header("TTL", "3600")
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .body(body),
    )
}

pub(crate) fn start(app: Shared) -> anyhow::Result<()> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?;
    let host = app.lock().unwrap().host.clone();
    let (tx, mut rx) = mpsc::channel(12);
    QUEUE
        .set(tx)
        .map_err(|_| anyhow::anyhow!("推送服务已启动"))?;
    tokio::spawn(async move {
        let mut jobs = tokio::task::JoinSet::new();
        while let Some(item) = rx.recv().await {
            let app = app.clone();
            let Some(req) = request(&client, &item, &host) else {
                eprintln!("推送订阅无效");
                continue;
            };
            jobs.spawn(async move {
                match req.send().await {
                    Ok(resp)
                        if matches!(resp.status(), StatusCode::GONE | StatusCode::NOT_FOUND) =>
                    {
                        let mut app = app.lock().unwrap();
                        if let Some(map) = app.db["push"].as_object_mut()
                            && map.get(&item.session) == Some(&item.device)
                        {
                            map.remove(&item.session);
                            if app.save().is_err() {
                                eprintln!("推送订阅保存失败");
                            }
                        }
                    }
                    Ok(resp) if !resp.status().is_success() => {
                        eprintln!("推送服务返回 {}", resp.status())
                    }
                    Err(_) => eprintln!("推送失败"),
                    _ => {}
                }
            });
            if jobs.len() >= 12 {
                jobs.join_next().await;
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_requires_an_approved_origin_and_valid_point() {
        let mut device = json!({"endpoint":"https://fcm.googleapis.com/abc",
            "keys":{"auth": URL_SAFE_NO_PAD.encode([0;16]),"p256dh":vapid_keys()["Public"]}});
        assert!(subscription(&device).is_some());
        for endpoint in [
            "http://fcm.googleapis.com",
            "https://fcm.googleapis.com:8080",
            "https://fcm.googleapis.com.example.org",
            "https://user@web.push.apple.com",
        ] {
            device["endpoint"] = json!(endpoint);
            assert!(subscription(&device).is_none());
        }
        device["endpoint"] = json!("https://web.push.apple.com");
        device["keys"]["p256dh"] = json!(URL_SAFE_NO_PAD.encode([0; 65]));
        assert!(subscription(&device).is_none());
    }
}
