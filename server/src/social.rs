use super::*;
use messaging::{bad, message_index};

fn add_contact(map: &mut Value, uid: &str, peer: &str) {
    if map[uid].is_null() {
        map[uid] = json!([]);
    }
    let ids = map[uid].as_array_mut().unwrap();
    if !ids.iter().any(|v| v == peer) {
        ids.push(json!(peer));
    }
}

impl App {
    pub fn social(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let id = s(p, "id");
        let text = s(p, "text");
        match action {
            "friend" => {
                let handle = id.trim().to_lowercase();
                let peer = s(&self.db["cloud"]["Logins"][handle], "UID").to_owned();
                if peer.is_empty() || friends(&self.db, uid, &peer) {
                    return Err(bad("未找到账号或已经是好友"));
                }
                if !valid(text, 120) {
                    return Err(bad("验证消息最多 120 字"));
                }
                self.db["greetings"][format!("{peer}/{uid}")] = json!(text.trim());
                add_contact(&mut self.db["cloud"]["Pending"], &peer, uid);
                Ok(json!({}))
            }
            "answerFriend" => {
                let pending = &mut self.db["cloud"]["Pending"][uid];
                let i = arr(pending)
                    .iter()
                    .position(|v| v == id)
                    .ok_or_else(|| bad("好友请求不存在"))?;
                pending.as_array_mut().unwrap().remove(i);
                self.db["greetings"]
                    .as_object_mut()
                    .unwrap()
                    .remove(&format!("{uid}/{id}"));
                if p["enabled"] != true {
                    return Ok(json!({}));
                }
                let contacts = &mut self.db["cloud"]["Contacts"];
                add_contact(contacts, uid, id);
                add_contact(contacts, id, uid);
                Ok(json!({"id":make_chat(&mut self.db,vec![uid.into(),id.into()],"")}))
            }
            "chat" | "edit" => self.edit_chat(action, uid, p),
            "group" => self.group(uid, p),
            "groupCode" | "previewCode" | "joinCode" => self.group_code(action, uid, p),
            "poll" | "vote" | "closePoll" => self.poll_action(action, uid, p),
            _ => Err(bad("不支持此操作")),
        }
    }

    fn edit_chat(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let name = s(p, "name").trim();
        if !valid(name, 120) {
            return Err(bad("群聊名称不能超过 120 个字符"));
        }
        let mut members = vec![uid.to_owned()];
        let mut group = None;
        if action == "edit" {
            let i = chat(&self.db, uid, s(p, "chat")).ok_or_else(|| bad("会话不存在或没有权限"))?;
            let c = &self.db["chats"][i];
            if !s(c, "leader").is_empty() {
                if c["leader"] != uid {
                    return Err(bad("仅群主可以修改群聊"));
                }
                group = Some(i);
            }
            members = arr(&c["members"])
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
        }
        let before = members.len();
        for v in arr(&p[if action == "edit" { "add" } else { "members" }]) {
            let peer = v.as_str().unwrap();
            if user(&self.db, peer).is_none() {
                return Err(bad("找不到联系人"));
            }
            if !members.iter().any(|m| m == peer) {
                members.push(peer.to_owned());
            }
        }
        if let Some(i) = group {
            let c = &mut self.db["chats"][i];
            c["members"] = json!(members);
            if !p["name"].is_null() {
                c["name"] = json!(name);
            }
            return Ok(json!({"id":c["id"]}));
        }
        // Adding members to a direct chat must not expose its existing history.
        if action == "edit" {
            if members.len() == before {
                return Err(bad("请添加新成员"));
            }
            members.retain(|m| m != uid);
            members.insert(0, uid.to_owned());
        }
        Ok(json!({"id":make_chat(&mut self.db,members,name)}))
    }

    fn group(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let cid = s(p, "chat");
        let i = chat(&self.db, uid, cid)
            .filter(|i| !s(&self.db["chats"][*i], "leader").is_empty())
            .ok_or_else(|| bad("群聊不存在或已退出"))?;
        let c = &mut self.db["chats"][i];
        let kind = s(p, "kind");
        let id = s(p, "id");
        if c["leader"] != uid && kind != "leave" {
            return Err(bad("只有群主可以操作"));
        }
        match kind {
            "notice" => {
                if !valid(s(p, "text"), 500) {
                    return Err(bad("公告最多 500 字"));
                }
                c["notice"] = json!(s(p, "text").trim());
            }
            "transfer" => {
                if id == uid || !arr(&c["members"]).iter().any(|v| v == id) {
                    return Err(bad("请选择其他群成员"));
                }
                c["leader"] = json!(id);
            }
            "leave" | "remove" => {
                let target = if kind == "leave" { uid } else { id };
                if c["leader"] == target {
                    return Err(bad("群主请先转让群主或解散群聊"));
                }
                let members = c["members"].as_array_mut().unwrap();
                let j = members
                    .iter()
                    .position(|v| v == target)
                    .ok_or_else(|| bad("该成员不在群内"))?;
                members.remove(j);
            }
            "dissolve" => c["members"] = json!([]),
            _ => return Err(bad("无效的群操作")),
        }
        if kind != "notice" {
            self.db["groupLinks"].as_object_mut().unwrap().remove(cid);
        }
        Ok(json!({"id":cid}))
    }

    fn group_code(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let time = now();
        if action == "groupCode" {
            let cid = s(p, "chat");
            if !chat(&self.db, uid, cid).is_some_and(|i| self.db["chats"][i]["leader"] == uid) {
                return Err(bad("请群主分享入群二维码"));
            }
            if p["kind"] == "revoke" {
                self.db["groupLinks"].as_object_mut().unwrap().remove(cid);
                return Ok(json!({}));
            }
            let link = &mut self.db["groupLinks"][cid];
            if link["until"].as_i64().unwrap_or(0) <= time || p["kind"] == "reset" {
                *link = json!({"key":key(),"until":time+7*86_400_000});
            }
            return Ok(link.clone());
        }
        for (i, c) in arr(&self.db["chats"]).iter().enumerate() {
            let link = &self.db["groupLinks"][s(c, "id")];
            let members = arr(&c["members"]);
            let leader = s(c, "leader");
            if link["key"] != p["id"]
                || link["until"].as_i64().unwrap_or(0) <= time
                || members.is_empty()
                || leader.is_empty()
            {
                continue;
            }
            let joined = members.iter().any(|v| v == uid);
            if action == "previewCode" {
                let owner = user(&self.db, leader).map_or("", |j| s(&self.db["users"][j], "name"));
                return Ok(
                    json!({"name":c["name"],"count":members.len(),"owner":owner,"joined":joined}),
                );
            }
            let result = json!({"id":c["id"]});
            if !joined {
                self.db["chats"][i]["members"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!(uid));
            }
            return Ok(result);
        }
        Err(bad("群二维码已失效，请联系群主"))
    }

    fn poll_action(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let i = chat(&self.db, uid, s(p, "chat"))
            .filter(|i| !s(&self.db["chats"][*i], "leader").is_empty())
            .ok_or_else(|| bad("仅群聊可投票"))?;
        let c = &mut self.db["chats"][i];
        if action == "poll" {
            let title = s(p, "text").trim();
            let raw = arr(&p["options"]);
            if title.is_empty() || !valid(title, 100) || !(2..=8).contains(&raw.len()) {
                return Err(bad("请填写 100 字以内的主题和 2 至 8 个选项"));
            }
            let mut options = Vec::new();
            for v in raw {
                let option = v.as_str().unwrap().trim();
                if option.is_empty() || !valid(option, 60) || options.contains(&option) {
                    return Err(bad("每个选项 1 至 60 字，不能重复"));
                }
                options.push(option);
            }
            let id = format!("m_{}", key());
            c["messages"].as_array_mut().unwrap().push(json!({"id":id,"from":uid,"at":now(),"text":title,"kind":"poll","poll":{"options":options,"votes":{},"closed":false}}));
            return Ok(json!({"id":id}));
        }
        let j = message_index(c, s(p, "id"))
            .filter(|j| c["messages"][*j]["poll"]["closed"] == false)
            .ok_or_else(|| bad("投票不存在或已结束"))?;
        let leader = c["leader"] == uid;
        let m = &mut c["messages"][j];
        if action == "closePoll" {
            if !leader && m["from"] != uid {
                return Err(bad("仅发起人或群主可结束投票"));
            }
            m["poll"]["closed"] = json!(true);
        } else {
            let poll = &mut m["poll"];
            let n = p["amount"].as_u64().unwrap_or(0);
            if n == 0
                || n > arr(&poll["options"]).len() as u64
                || poll["votes"][uid].as_i64().unwrap_or(0) != 0
            {
                return Err(bad("选项无效或已投票"));
            }
            poll["votes"][uid] = json!(n);
        }
        Ok(json!({}))
    }
}
