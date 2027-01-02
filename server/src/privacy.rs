use super::*;

const GRACE_MS: i64 = 7 * 24 * 3600 * 1000;

pub(crate) fn show_presence(db: &Value, viewer: &str, subject: &str) -> bool {
    viewer == subject
        || match s(&db["privacy"][subject], "presence") {
            "hidden" => false,
            "friends" => friends(db, subject, viewer),
            _ => true,
        }
}

fn forget(map: &mut Value, uid: &str) {
    if let Some(entries) = map.as_object_mut() {
        entries.remove(uid);
    }
}

fn exclude(list: &mut Value, uid: &str) {
    if let Some(ids) = list.as_array_mut() {
        ids.retain(|id| id != uid);
    }
}

impl App {
    pub(crate) fn privacy(
        &mut self,
        action: &str,
        uid: &str,
        session: &str,
        p: &Value,
    ) -> ApiResult<Value> {
        if p["actor"] != uid {
            return Err(err(403, "账号已改变"));
        }
        if action == "privacy" {
            let presence = s(p, "presence");
            let strangers = s(p, "strangers");
            if !matches!(presence, "members" | "friends" | "hidden")
                || !matches!(strangers, "requests" | "silent" | "deny")
            {
                return Err(err(400, "隐私设置无效"));
            }
            self.db["privacy"][uid] = json!({"presence":presence,"strangers":strangers});
            if strangers != "requests" {
                self.db["greetings"]
                    .as_object_mut()
                    .unwrap()
                    .retain(|key, _| {
                        key.split_once('/')
                            .is_none_or(|(recipient, _)| recipient != uid)
                    });
            }
            if strangers == "deny" {
                forget(&mut self.db["cloud"]["Pending"], uid);
            }
            self.save()?;
            return Ok(json!({}));
        }
        self.reauthenticate(uid, p)?;
        if action == "exportData" {
            return self.personal_export(uid);
        }
        if self.role(uid) == "admin" {
            return Err(err(409, "请先从服务器管理员名单移除此账号"));
        }
        let due = now() + GRACE_MS;
        self.db["deleteAfter"][uid] = json!(due);
        self.revoke_other_sessions(uid, Some(session));
        forget(&mut self.db["push"], session);
        self.save()?;
        self.last_seen.remove(uid);
        Ok(json!({"deleteAfter":due}))
    }

    pub(crate) fn cancel_deletion(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        self.reauthenticate(uid, p)?;
        if !self.db["deleteAfter"][uid]
            .as_i64()
            .is_some_and(|due| due > now())
        {
            return Err(err(409, "注销申请已失效或已过期"));
        }
        forget(&mut self.db["deleteAfter"], uid);
        self.save()?;
        Ok(json!({}))
    }

    fn personal_export(&self, uid: &str) -> ApiResult<Value> {
        let db = &self.db;
        let me = user(db, uid).ok_or_else(|| err(404, "找不到账号"))?;
        let mut chats = Vec::new();
        for c in arr(&db["chats"]) {
            if !arr(&c["members"]).iter().any(|id| id == uid) {
                continue;
            }
            let messages: Vec<_> = arr(&c["messages"])
                .iter()
                .filter(|m| {
                    m["from"] == uid && !messaging::disappearing(m) && m["expiresAt"].is_null()
                })
                .collect();
            chats.push(json!({"id":c["id"],"name":c["name"],"messages":messages}));
        }
        let (posts, scheduled) = social::visible_posts(db, uid);
        let (wallet, _) = self.wallet(uid, now());
        let files: Vec<_> = db["files"]
            .as_object()
            .unwrap()
            .values()
            .filter(|f| f["owner"] == uid)
            .collect();
        Ok(json!({
            "exportedAt":now(),"profile":db["users"][me],"contacts":db["cloud"]["Contacts"][uid],
            "email":db["security"][uid]["email"],"loginHistory":db["security"][uid]["history"],
            "preferencesJson":self.prefs(uid)?,"privacy":db["privacy"][uid],"readPrivate":db["readPrivate"][uid],
            "retention":db["retention"][uid],"chats":chats,"files":files,"wallet":wallet,
            "posts":posts.iter().filter(|post| post["from"] == uid).collect::<Vec<_>>(),
            "favoritePosts":posts.iter().filter(|post| post["favorite"] == true).map(|post| &post["id"]).collect::<Vec<_>>(),
            "scheduledPosts":scheduled,
            "messageTasks":arr(&db["messageTasks"]).iter().filter(|t| t["owner"] == uid).collect::<Vec<_>>()
        }))
    }

    fn revoke_other_sessions(&mut self, uid: &str, keep: Option<&str>) {
        let sessions: Vec<_> = self.db["sessions"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(id, owner)| *owner == uid && Some(id.as_str()) != keep)
            .map(|(id, _)| id.clone())
            .collect();
        for session in sessions {
            self.expire_device(&session);
        }
    }

    pub(crate) fn cleanup_accounts(&mut self, time: i64) -> ApiResult<()> {
        let due: Vec<_> = self.db["deleteAfter"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, at)| at.as_i64().is_some_and(|n| n <= time))
            .map(|(id, _)| id.clone())
            .collect();
        for uid in due {
            let i = user(&self.db, &uid).ok_or_else(|| err(500, "注销清理记录无效"))?;
            if uid == "owner" || self.role(&uid) == "admin" {
                return Err(err(409, "请先从服务器管理员名单移除此账号"));
            }
            self.remove_personal_data(&uid, i, time);
            // A failed SQLite commit must never leave the restored account missing its files.
            let files = self.detach_personal_files(&uid);
            self.db["pendingCleanup"][&uid] = json!(files);
            self.save()?;
            self.last_seen.remove(&uid);
        }
        let pending = self.db["pendingCleanup"].as_object().unwrap();
        if !pending.is_empty() {
            for (uid, files) in pending {
                self.unlink_personal_files(uid, files)?;
            }
            self.db["pendingCleanup"] = json!({});
            self.save()?;
        }
        Ok(())
    }

    fn remove_personal_data(&mut self, uid: &str, index: usize, time: i64) {
        self.revoke_other_sessions(uid, None);
        let db = &mut self.db;
        db["cloud"]["Logins"]
            .as_object_mut()
            .unwrap()
            .retain(|_, login| login["UID"] != uid);
        db["users"][index] =
            json!({"id":uid,"name":"已注销账号","avatar":"a1","deleted":true,"blocked":true});
        for key in [
            "security",
            "privacy",
            "readPrivate",
            "retention",
            "memeFiles",
            "deleteAfter",
        ] {
            forget(&mut db[key], uid);
        }
        if let Some(policy) = db["administration"].as_object_mut() {
            for key in ["roles", "quotas"] {
                if let Some(map) = policy.get_mut(key) {
                    forget(map, uid);
                }
            }
        }
        for key in ["Contacts", "Pending"] {
            let map = &mut db["cloud"][key];
            forget(map, uid);
            for ids in map.as_object_mut().unwrap().values_mut() {
                exclude(ids, uid);
            }
        }
        db["greetings"]
            .as_object_mut()
            .unwrap()
            .retain(|key, _| !key.split('/').any(|id| id == uid));
        db["messageTasks"]
            .as_array_mut()
            .unwrap()
            .retain(|t| t["owner"] != uid);
        let posts = db["posts"].as_array_mut().unwrap();
        posts.retain(|post| post["from"] != uid);
        for post in posts {
            for key in ["likes", "favorites", "audience"] {
                if let Some(ids) = post.get_mut(key) {
                    exclude(ids, uid);
                }
            }
            post["comments"]
                .as_array_mut()
                .unwrap()
                .retain(|comment| comment["from"] != uid);
        }
        for order in db["pointOrders"].as_object_mut().unwrap().values_mut() {
            if order["from"] == uid {
                order["note"] = json!("");
            }
        }
        let mut groups = Vec::new();
        for (i, c) in db["chats"].as_array_mut().unwrap().iter_mut().enumerate() {
            if !s(c, "leader").is_empty() && arr(&c["members"]).iter().any(|id| id == uid) {
                exclude(&mut c["members"], uid);
                if c["leader"] == uid {
                    c["leader"] = json!(c["members"][0].as_str().unwrap_or_default());
                }
                groups.push((i, s(c, "id").to_owned()));
            }
            if let Some(receipts) = c.get_mut("receipts") {
                forget(receipts, uid);
            }
            for m in c["messages"].as_array_mut().unwrap() {
                if m["from"] == uid {
                    *m = messaging::tombstone(m);
                    continue;
                }
                if m["burnAfterRead"].is_i64() && arr(&m["recipients"]).iter().any(|id| id == uid) {
                    exclude(&mut m["recipients"], uid);
                    if arr(&m["recipients"]).is_empty() {
                        *m = messaging::tombstone(m);
                        continue;
                    }
                }
                if let Some(reactions) = m.get_mut("reactions") {
                    forget(reactions, uid);
                }
                if let Some(mentions) = m.get_mut("mentions") {
                    exclude(mentions, uid);
                }
                if let Some(votes) = m.get_mut("poll").and_then(|poll| poll.get_mut("votes")) {
                    forget(votes, uid);
                }
            }
        }
        for (i, id) in groups {
            forget(&mut self.db["groupLinks"], &id);
            self.update_recipients(i, time);
        }
    }
}
