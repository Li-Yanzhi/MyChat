use super::*;
use messaging::{bad, message_index};
use std::collections::HashSet;
use std::sync::LazyLock;

// A missing audience is the legacy "all friends" policy. An empty list is private.
pub(crate) fn published_to(db: &Value, uid: &str, post: &Value) -> bool {
    let author = s(post, "from");
    post.get("due").is_none()
        && (uid == author
            || (friends(db, uid, author)
                && post
                    .get("audience")
                    .is_none_or(|list| arr(list).iter().any(|id| id == uid))))
}

pub(crate) fn visible_posts(db: &Value, uid: &str) -> (Vec<Value>, Vec<Value>) {
    let (mut posts, mut scheduled) = (Vec::new(), Vec::new());
    for post in arr(&db["posts"]) {
        let mine = post["from"] == uid;
        let pending = post.get("due").is_some();
        if !(pending && mine || published_to(db, uid, post)) {
            continue;
        }
        let mut item = post.clone();
        let fields = item.as_object_mut().unwrap();
        fields.remove("favorites");
        if !mine {
            fields.remove("audience");
        }
        if pending {
            scheduled.push(item);
        } else {
            item["favorite"] = json!(arr(&post["favorites"]).iter().any(|id| id == uid));
            posts.push(item);
        }
    }
    (posts, scheduled)
}

fn post_topics(p: &Value) -> ApiResult<Vec<String>> {
    static HASHTAG: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?:^|\s)[#＃]([\p{L}\p{M}\p{N}_-]+)").unwrap());
    let invalid = || bad("最多 5 个话题，每个话题 1 至 30 字，不能包含空白或井号");
    let mut topics = Vec::new();
    for raw in arr(&p["topics"]) {
        let topic = raw
            .as_str()
            .ok_or_else(invalid)?
            .trim()
            .trim_matches(['#', '＃']);
        if topic.is_empty()
            || !valid(topic, 30)
            || topic.contains(['#', '＃'])
            || topic.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(invalid());
        }
        if !topics.iter().any(|t| t == topic) {
            if topics.len() == 5 {
                return Err(invalid());
            }
            topics.push(topic.to_owned());
        }
    }
    for capture in HASHTAG.captures_iter(s(p, "text")) {
        if topics.len() == 5 {
            break;
        }
        if valid(&capture[1], 30) && !topics.iter().any(|t| t == &capture[1]) {
            topics.push(capture[1].to_owned());
        }
    }
    Ok(topics)
}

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
                if peer.is_empty()
                    || friends(&self.db, uid, &peer)
                    || !self.db["deleteAfter"][&peer].is_null()
                    || self.db["privacy"][&peer]["strangers"] == "deny"
                {
                    return Err(bad("未找到账号或已经是好友"));
                }
                if !valid(text, 120) {
                    return Err(bad("验证消息最多 120 字"));
                }
                if self.db["privacy"][&peer]["strangers"] != "silent" {
                    self.db["greetings"][format!("{peer}/{uid}")] = json!(text.trim());
                }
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
            "post" => self.create_post(uid, p),
            "like" | "comment" | "removePost" | "favoritePost" | "cancelPost" => {
                self.post_action(action, uid, p)
            }
            _ => Err(bad("不支持此操作")),
        }
    }

    fn create_post(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let text = s(p, "text");
        let files = arr(&p["files"]);
        let time = now();
        let id = format!("p_{}", key());
        let topics = post_topics(p)?;
        let mut post = json!({"id":id,"from":uid,"at":time,"text":text,"files":files,
            "topics":topics,"likes":[],"comments":[],"favorites":[]});
        if let Some(due) = p.get("due") {
            if !due
                .as_i64()
                .is_some_and(|d| d > time && d <= time + 31_536_000_000)
            {
                return Err(bad("请选择未来一年内的发布时间"));
            }
            if arr(&self.db["posts"])
                .iter()
                .filter(|t| t["from"] == uid && t.get("due").is_some())
                .count()
                >= 100
            {
                return Err(bad("最多可同时安排 100 条定时动态"));
            }
            post["due"] = due.clone();
        }
        if let Some(audience) = p.get("audience") {
            let mut seen = HashSet::new();
            if !arr(audience).iter().all(|v| {
                v.as_str().is_some_and(|peer| {
                    peer != uid
                        && seen.insert(peer)
                        && friends(&self.db, uid, peer)
                        && user(&self.db, peer).is_some()
                })
            }) {
                return Err(bad("可见名单只能包含不同的好友"));
            }
            post["audience"] = audience.clone();
        }
        let invalid = || bad("请填写内容或选择至多 9 张图片或 1 个短视频");
        if files.len() > 9 || files.is_empty() && text.trim().is_empty() {
            return Err(invalid());
        }
        let mut seen = HashSet::new();
        for file in files {
            let fid = file.as_str().ok_or_else(invalid)?;
            let meta = files::shareable(&self.db, uid, fid)
                .filter(|f| {
                    f["owner"] == uid || (p.get("audience").is_none() && p.get("due").is_none())
                })
                .ok_or_else(|| bad("文件不存在或没有权限"))?;
            if !seen.insert(fid) {
                return Err(invalid());
            }
            match s(meta, "kind") {
                "video" if files.len() == 1 => post["video"] = file.clone(),
                "image" => (),
                _ => return Err(invalid()),
            }
        }
        self.db["posts"].as_array_mut().unwrap().push(post);
        Ok(json!({"id":id}))
    }

    fn post_action(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let index = arr(&self.db["posts"])
            .iter()
            .position(|post| {
                post["id"] == p["id"]
                    && if action == "cancelPost" {
                        post["from"] == uid && post.get("due").is_some()
                    } else {
                        published_to(&self.db, uid, post)
                    }
            })
            .ok_or_else(|| err(403, "动态已删除或不存在"))?;
        let posts = self.db["posts"].as_array_mut().unwrap();
        let post = &mut posts[index];
        match action {
            "like" | "favoritePost" => {
                let key = if action == "like" {
                    "likes"
                } else {
                    "favorites"
                };
                let ids = post[key].as_array_mut().unwrap();
                let current = ids.iter().any(|v| v == uid);
                let enabled = if action == "like" {
                    !current
                } else {
                    p["enabled"].as_bool().ok_or_else(|| bad("缺少设置"))?
                };
                if enabled && !current {
                    ids.push(json!(uid));
                } else if !enabled {
                    ids.retain(|v| v != uid);
                }
            }
            "comment" => {
                let text = s(p, "text");
                if text.trim().is_empty() {
                    return Err(bad("评论不能为空"));
                }
                post["comments"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"from":uid,"at":now(),"text":text}));
            }
            _ => {
                if post["from"] != uid {
                    return Err(bad("只能删除自己发布的动态"));
                }
                posts.remove(index);
            }
        }
        Ok(json!({}))
    }

    pub(crate) fn publish_posts(&mut self, time: i64) -> ApiResult<()> {
        let due: Vec<_> = arr(&self.db["posts"])
            .iter()
            .enumerate()
            .filter(|(_, post)| post["due"].as_i64().is_some_and(|d| d <= time))
            .filter(|(_, post)| {
                let uid = s(post, "from");
                !self.in_maintenance(uid)
                    && self.db["deleteAfter"][uid].is_null()
                    && user(&self.db, uid).is_some_and(|i| self.db["users"][i]["blocked"] != true)
            })
            .map(|(i, _)| i)
            .collect();
        if !due.is_empty() {
            for i in due {
                let post = &mut self.db["posts"][i];
                post["at"] = post.as_object_mut().unwrap().remove("due").unwrap();
            }
            self.save()?;
        }
        Ok(())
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
        if matches!(kind, "leave" | "remove" | "dissolve") {
            self.update_recipients(i, now());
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_posts_follow_friendship_and_an_empty_audience_stays_private() {
        let mut db = json!({
            "cloud":{"Contacts":{"a":["b"],"b":["a"]}},
            "files":{"f_image":{"owner":"a"}},
            "posts":[{"id":"old","from":"a","files":["f_image"],"likes":[],"comments":[]}]
        });
        assert_eq!(visible_posts(&db, "b").0.len(), 1);
        assert!(files::readable(&db, "b", "f_image").is_some());
        db["posts"][0]["audience"] = json!([]);
        assert!(visible_posts(&db, "b").0.is_empty());
        assert!(files::readable(&db, "b", "f_image").is_none());
        db["posts"][0]["audience"] = json!(["b"]);
        db["cloud"]["Contacts"]["b"] = json!([]);
        assert!(visible_posts(&db, "b").0.is_empty());
        assert!(files::readable(&db, "b", "f_image").is_none());
        assert_eq!(visible_posts(&db, "a").0.len(), 1);
    }
}
