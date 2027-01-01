use super::*;
use std::sync::LazyLock;
mod tasks;

pub(crate) fn bad(message: &str) -> ApiError {
    err(400, message)
}

pub(crate) fn message_index(c: &Value, id: &str) -> Option<usize> {
    arr(&c["messages"])
        .iter()
        .position(|m| m["id"] == id && m["revoked"] != true)
}

fn mentions(db: &Value, c: &Value, uid: &str, text: &str) -> Vec<Value> {
    static PATTERN: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?:^|[^a-zA-Z0-9_])@([a-zA-Z][a-zA-Z0-9_]*)").unwrap()
    });
    let handles: std::collections::HashSet<_> = PATTERN
        .captures_iter(text)
        .map(|m| m[1].to_ascii_lowercase())
        .collect();
    arr(&c["members"])
        .iter()
        .filter(|id| {
            let peer = id.as_str().unwrap();
            peer != uid
                && user(db, peer).is_some_and(|i| {
                    handles.contains(&s(&db["users"][i], "handle").to_ascii_lowercase())
                })
        })
        .cloned()
        .collect()
}

impl App {
    pub fn ack(&mut self, uid: &str, p: &Value) -> ApiResult<bool> {
        let acks = arr(&p["acks"]);
        if p["actor"] != uid || acks.len() > 100 {
            return Err(bad("回执账号或数量错误"));
        }
        let mut updates = HashMap::new();
        for a in acks {
            let invalid = || bad("无效的消息进度");
            let i = chat(&self.db, uid, s(a, "chat")).ok_or_else(invalid)?;
            let c = &self.db["chats"][i];
            let read = a["read"].as_i64().unwrap_or(0);
            let delivered = a["delivered"].as_i64().unwrap_or(0);
            if read < 0 || delivered < read || delivered > arr(&c["messages"]).len() as i64 {
                return Err(invalid());
            }
            let old = updates.get(&i).unwrap_or(&c["receipts"][uid]);
            let d = old["delivered"].as_i64().unwrap_or(0);
            let r = old["read"].as_i64().unwrap_or(0);
            if delivered > d || read > r {
                updates.insert(i, json!({"delivered":d.max(delivered),"read":r.max(read)}));
            }
        }
        let changed = !updates.is_empty();
        for (i, r) in updates {
            self.db["chats"][i]["receipts"][uid] = r;
        }
        Ok(changed)
    }

    pub fn messaging(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let id = s(p, "id");
        let text = s(p, "text");
        match action {
            "profile" => {
                let name = s(p, "name").trim();
                if name.is_empty() || !valid(name, 40) || name.contains(['\r', '\n']) {
                    return Err(bad("昵称需为 1 至 40 个字符"));
                }
                if !valid(s(p, "bio"), 160) {
                    return Err(bad("个性签名不能超过 160 个字符"));
                }
                let avatar = match s(p, "avatar") {
                    "" => "a2",
                    v => v,
                };
                if !(avatar.len() <= 40
                    && avatar
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-'))
                    && !files::readable(&self.db, uid, avatar).is_some_and(|f| f["kind"] == "image")
                {
                    return Err(bad("头像无效"));
                }
                let region = s(p, "region");
                if !valid(region, 48)
                    || region.contains(['\r', '\n'])
                    || !matches!(s(p, "gender"), "" | "男" | "女" | "其他")
                {
                    return Err(bad("请检查地区和性别"));
                }
                let i = user(&self.db, uid).ok_or_else(|| bad("找不到联系人"))?;
                let u = &mut self.db["users"][i];
                u["name"] = json!(name);
                u["avatar"] = json!(avatar);
                u["region"] = json!(region.trim());
                u["bio"] = json!(s(p, "bio"));
                u["gender"] = json!(s(p, "gender"));
            }
            "readPrivacy" => {
                self.db["readPrivate"][uid] =
                    json!(p["enabled"].as_bool().ok_or_else(|| bad("缺少设置"))?);
            }
            "post" => {
                let ids = arr(&p["files"]);
                if ids.len() > 9 || ids.is_empty() && text.trim().is_empty() {
                    return Err(bad("请填写内容或选择至多 9 张图片"));
                }
                if !ids.iter().all(|v| {
                    files::readable(&self.db, uid, v.as_str().unwrap())
                        .is_some_and(|f| f["kind"] == "image")
                }) {
                    return Err(bad("图片不存在或没有权限"));
                }
                let id = format!("p_{}", key());
                self.db["posts"].as_array_mut().unwrap().push(json!({"id":id,"from":uid,"at":now(),"text":text,"files":ids,"likes":[],"comments":[]}));
                return Ok(json!({"id":id}));
            }
            "like" | "comment" | "removePost" => {
                let posts = self.db["posts"].as_array_mut().unwrap();
                let i = posts
                    .iter()
                    .position(|post| post["id"] == id)
                    .ok_or_else(|| bad("动态已删除或不存在"))?;
                match action {
                    "like" => {
                        let likes = posts[i]["likes"].as_array_mut().unwrap();
                        if let Some(j) = likes.iter().position(|v| v == uid) {
                            likes.remove(j);
                        } else {
                            likes.push(json!(uid));
                        }
                    }
                    "comment" => {
                        if text.trim().is_empty() {
                            return Err(bad("评论不能为空"));
                        }
                        posts[i]["comments"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"from":uid,"at":now(),"text":text}));
                    }
                    _ => {
                        if posts[i]["from"] != uid {
                            return Err(bad("只能删除自己发布的动态"));
                        }
                        posts.remove(i);
                    }
                }
            }
            "send" => return self.send_message(uid, p),
            "forwardBatch" => return self.forward(uid, p),
            "editMessage" => return self.edit_message(uid, p),
            "meme" => return self.update_meme(uid, p),
            "schedule" | "remind" | "cancelTask" | "retention" => {
                return self.manage_task(action, uid, p);
            }
            "react" | "revoke" => {
                let i =
                    chat(&self.db, uid, s(p, "chat")).ok_or_else(|| bad("会话不存在或没有权限"))?;
                let c = &mut self.db["chats"][i];
                let j = message_index(c, id).ok_or_else(|| {
                    bad(if action == "react" {
                        "消息或回应无效"
                    } else {
                        "只能撤回自己发送的消息"
                    })
                })?;
                let m = &mut c["messages"][j];
                if action == "react" {
                    if m["kind"] == "points"
                        || !matches!(text, "👍" | "❤️" | "😂" | "😮" | "👏" | "🎉")
                    {
                        return Err(bad("消息或回应无效"));
                    }
                    if m["reactions"][uid] == text {
                        m["reactions"].as_object_mut().unwrap().remove(uid);
                    } else {
                        m["reactions"][uid] = json!(text);
                    }
                } else {
                    if m["from"] != uid {
                        return Err(bad("只能撤回自己发送的消息"));
                    }
                    if !m["poll"].is_null() {
                        return Err(bad("请结束投票"));
                    }
                    if m["kind"] == "points" {
                        return Err(bad("积分交易不能撤回"));
                    }
                    *m = json!({"id":id,"from":uid,"at":m["at"],"kind":"text","text":"","revoked":true});
                }
            }
            _ => return Err(bad("不支持此操作")),
        }
        Ok(json!({}))
    }

    fn edit_message(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let denied = || err(403, "只能编辑自己发送的普通文字消息");
        let i = chat(&self.db, uid, s(p, "chat")).ok_or_else(denied)?;
        let c = &self.db["chats"][i];
        let j = message_index(c, s(p, "id")).ok_or_else(denied)?;
        let original = &c["messages"][j];
        if original["from"] != uid || original["kind"] != "text" || !original["poll"].is_null() {
            return Err(denied());
        }
        let text = s(p, "text");
        if text.trim().is_empty() || original["text"] == text {
            return Err(bad("请修改内容，不能发送空消息"));
        }
        let revision = arr(&original["revisions"]).len();
        if p["revision"].as_i64().unwrap_or(0) != revision as i64 {
            return Err(err(409, "消息已更新，请查看后重新编辑"));
        }
        if revision >= 20 {
            return Err(bad("每条消息最多编辑 20 次"));
        }
        let mut revisions = arr(&original["revisions"]).to_vec();
        revisions.push(json!({"at":now(),"text":original["text"]}));
        let mentions = (!s(c, "leader").is_empty()).then(|| mentions(&self.db, c, uid, text));
        let message = &mut self.db["chats"][i]["messages"][j];
        message["revisions"] = Value::Array(revisions);
        message["text"] = json!(text);
        if let Some(ids) = mentions {
            message["mentions"] = Value::Array(ids);
        }
        Ok(json!({"revision":revision+1}))
    }

    fn update_meme(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let id = s(p, "file");
        if p["actor"] != uid || !p["enabled"].is_boolean() {
            return Err(bad("请确认账号和同步操作"));
        }
        let mut ids = arr(&self.db["memeFiles"][uid]).to_vec();
        if p["enabled"] == true {
            let file = &self.db["files"][id];
            if file["owner"] != uid || file["kind"] != "image" {
                return Err(bad("请选择自己上传的图片"));
            }
            if !ids.contains(&p["file"]) {
                ids.push(json!(id));
            }
        } else {
            let pos = ids
                .iter()
                .position(|v| v == id)
                .ok_or_else(|| err(404, "这张 Meme 已移除"))?;
            ids.remove(pos);
        }
        self.db["memeFiles"][uid] = Value::Array(ids);
        Ok(json!({}))
    }

    fn send_message(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let cid = s(p, "chat");
        let i = chat(&self.db, uid, cid).ok_or_else(|| bad("会话不存在或没有权限"))?;
        let c = &self.db["chats"][i];
        let token = s(p, "id");
        let kind = s(p, "kind");
        let id = if token.is_empty() {
            format!("m_{}", key())
        } else {
            if !nonce(token) || p["actor"] != uid {
                return Err(bad("发送账号或消息编号无效"));
            }
            let id = format!("m_{}", digest(&format!("send/{uid}/{cid}/{token}")));
            if let Some(m) = arr(&c["messages"]).iter().find(|m| m["id"] == id) {
                let original = arr(&m["revisions"]).first().unwrap_or(m);
                if m["revoked"] != true
                    && (s(original, "text") != s(p, "text")
                        || ["file", "reply"].iter().any(|k| s(m, k) != s(p, k))
                        || arr(&m["alsoReply"]) != arr(&p["alsoreply"])
                        || !kind.is_empty() && m["kind"] != kind)
                {
                    return Err(bad("请求编号已使用"));
                }
                return Ok(json!({"id":id}));
            }
            id
        };
        let reply = s(p, "reply");
        let others = arr(&p["alsoreply"]);
        if others.len() > 29 || !others.is_empty() && reply.is_empty() {
            return Err(bad("每条回复可引用 1 至 30 条消息"));
        }
        if !reply.is_empty() {
            let ids: std::collections::HashSet<_> = others
                .iter()
                .filter_map(Value::as_str)
                .chain(std::iter::once(reply))
                .collect();
            if ids.len() != others.len() + 1
                || arr(&c["messages"])
                    .iter()
                    .filter(|m| {
                        m["revoked"] != true && m["kind"] != "sealed" && ids.contains(s(m, "id"))
                    })
                    .count()
                    != ids.len()
            {
                return Err(bad("有引用重复、已撤回或不可用，请重新选择"));
            }
        }
        let text = s(p, "text");
        let file = s(p, "file");
        let mut m = json!({"id":id,"from":uid,"at":now(),"text":text,"kind":"text"});
        if !reply.is_empty() {
            m["reply"] = json!(reply);
            if !others.is_empty() {
                m["alsoReply"] = json!(others);
            }
        }
        if kind == "sealed" {
            if p["audience"] != c["members"] || !reply.is_empty() || token.is_empty() {
                return Err(bad("成员已变化，请重新加密"));
            }
            if arr(&c["members"])
                .iter()
                .any(|v| s(&self.db["security"][v.as_str().unwrap()], "public").is_empty())
            {
                return Err(bad("成员尚未设置加密身份"));
            }
            if !file.is_empty() {
                let f = &self.db["files"][file];
                if f["owner"] != uid || f["name"] != "message.pgp" || !text.is_empty() {
                    return Err(bad("请上传密文附件"));
                }
                m["file"] = json!(file);
            } else if !text.starts_with("-----BEGIN PGP MESSAGE-----") {
                return Err(bad("密文格式无效"));
            }
            m["kind"] = json!("sealed");
        } else if file.is_empty() {
            if !matches!(kind, "" | "text") {
                return Err(bad("缺少附件"));
            }
            if text.trim().is_empty() {
                return Err(bad("不能发送空消息"));
            }
            if !s(c, "leader").is_empty() {
                m["mentions"] = Value::Array(mentions(&self.db, c, uid, text));
            }
        } else {
            let f =
                files::readable(&self.db, uid, file).ok_or_else(|| bad("文件不存在或没有权限"))?;
            let kind = if kind.is_empty() { s(f, "kind") } else { kind };
            if kind != "file" && f["kind"] != kind && !(kind == "voice" && f["kind"] == "video") {
                return Err(bad("附件类型不匹配"));
            }
            m["kind"] = json!(kind);
            m["file"] = json!(file);
            m["name"] = f["name"].clone();
            m["size"] = f["size"].clone();
        }
        self.set_expiry(uid, cid, &mut m);
        self.db["chats"][i]["messages"]
            .as_array_mut()
            .unwrap()
            .push(m);
        Ok(json!({"id":id}))
    }

    fn forward(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let invalid = || bad("请选择会话和 1 至 30 条消息");
        let src = chat(&self.db, uid, s(p, "chat")).ok_or_else(invalid)?;
        let dst = chat(&self.db, uid, s(p, "id")).ok_or_else(invalid)?;
        let ids = arr(&p["ids"]);
        if !(1..=30).contains(&ids.len()) {
            return Err(invalid());
        }
        let at = now();
        let merge = p["merge"] == true;
        let mut batch = Vec::new();
        for m in arr(&self.db["chats"][src]["messages"]) {
            if ids.contains(&m["id"])
                && m["revoked"] != true
                && m["poll"].is_null()
                && matches!(s(m, "kind"), "text" | "image" | "video" | "file" | "voice")
            {
                let mut entry = json!({"kind":m["kind"],"text":s(m,"text"),"file":s(m,"file"),"name":s(m,"name"),"size":m["size"].as_i64().unwrap_or(0)});
                if merge {
                    let name = user(&self.db, s(m, "from"))
                        .map_or("联系人", |idx| s(&self.db["users"][idx], "name"));
                    entry["from"] = json!(name);
                    entry["at"] = m["at"].clone();
                } else {
                    entry["id"] = json!(format!("m_{}", key()));
                    entry["from"] = json!(uid);
                    entry["at"] = json!(at);
                }
                batch.push(entry);
            }
        }
        if batch.len() != ids.len() {
            return Err(bad("有消息重复、已撤回或无法转发，请重新选择"));
        }
        if merge {
            let entries = Value::Array(batch);
            batch = vec![
                json!({"id":format!("m_{}",key()),"from":uid,"at":at,"kind":"bundle",
                "text":format!("[聊天记录] {} 条消息",ids.len()), "bundle":entries}),
            ];
        }
        let count = batch.len();
        for m in &mut batch {
            self.set_expiry(uid, s(p, "id"), m);
        }
        self.db["chats"][dst]["messages"]
            .as_array_mut()
            .unwrap()
            .extend(batch);
        Ok(json!({"count":count}))
    }
}
