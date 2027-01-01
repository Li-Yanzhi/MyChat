use super::*;

impl App {
    pub(super) fn manage_task(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        let id = s(p, "id");
        if action == "cancelTask" {
            let tasks = self.db["messageTasks"].as_array_mut().unwrap();
            let i = tasks
                .iter()
                .position(|t| t["id"] == id && t["owner"] == uid)
                .ok_or_else(|| err(404, "任务已结束或不存在"))?;
            tasks.remove(i);
            return Ok(json!({}));
        }
        let cid = s(p, "chat");
        let index = chat(&self.db, uid, cid).ok_or_else(|| bad("会话不存在或没有权限"))?;
        if action == "retention" {
            let seconds = p["seconds"].as_i64().unwrap_or(-1);
            if seconds == 0 {
                if let Some(rules) = self.db["retention"][uid].as_object_mut() {
                    rules.remove(cid);
                }
            } else if (10..=31_536_000).contains(&seconds) {
                self.db["retention"][uid][cid] = json!(seconds);
            } else {
                return Err(bad("请选择 10 秒至 365 天，或设为 0 关闭"));
            }
            return Ok(json!({}));
        }
        let due = p["due"].as_i64().unwrap_or_default();
        let time = now();
        if due <= time || due > time + 31_536_000_000 {
            return Err(bad("请选择未来一年内的时间"));
        }
        if arr(&self.db["messageTasks"])
            .iter()
            .filter(|t| t["owner"] == uid)
            .count()
            >= 100
        {
            return Err(bad("最多保留 100 个任务，请先清理已完成的提醒"));
        }
        let (text, reminder) = if action == "remind" {
            if message_index(&self.db["chats"][index], id).is_none() {
                return Err(bad("原消息已撤回或不存在"));
            }
            ("", id)
        } else {
            if s(p, "text").trim().is_empty() {
                return Err(bad("请输入定时发送的文字"));
            }
            (s(p, "text"), "")
        };
        let task_id = key();
        self.db["messageTasks"].as_array_mut().unwrap().push(json!({
            "id":task_id,"owner":uid,"chat":cid,"due":due,"text":text,"reminder":reminder
        }));
        Ok(json!({"id":task_id}))
    }

    pub(super) fn set_expiry(&mut self, uid: &str, cid: &str, message: &mut Value) {
        let Some(seconds) = self.db["retention"][uid][cid]
            .as_i64()
            .filter(|s| (10..=31_536_000).contains(s))
        else {
            return;
        };
        let due = message["at"].as_i64().unwrap() + seconds * 1000;
        message["expiresAt"] = json!(due);
        self.next_message_expiry = self.next_message_expiry.min(due);
    }

    fn expire_messages(&mut self, time: i64) -> bool {
        if time < self.next_message_expiry {
            return false;
        }
        let mut changed = false;
        let mut next = i64::MAX;
        for c in self.db["chats"].as_array_mut().unwrap() {
            for message in c["messages"].as_array_mut().unwrap() {
                let Some(due) = message["expiresAt"].as_i64() else {
                    continue;
                };
                if due > time {
                    next = next.min(due);
                    continue;
                }
                // Keep receipt positions and delta IDs without retaining text, files or edits.
                *message = json!({"id":message["id"],"from":message["from"],"at":message["at"],
                    "kind":"text","text":"","revoked":true,"expired":true});
                changed = true;
            }
        }
        self.next_message_expiry = next;
        changed
    }

    pub(crate) fn run_message_tasks(&mut self, time: i64) -> ApiResult<()> {
        let expired = self.expire_messages(time);
        let mut due: Vec<_> = arr(&self.db["messageTasks"])
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t["reminder"] == ""
                    && t["error"].is_null()
                    && t["due"].as_i64().is_some_and(|d| d <= time)
                    && !self.in_maintenance(s(t, "owner"))
            })
            .map(|(i, t)| (i, t.clone()))
            .collect();
        if due.is_empty() && !expired {
            return Ok(());
        }
        due.sort_by_key(|(_, t)| t["due"].as_i64());
        let mut sent = Vec::new();
        for (index, task) in due {
            let uid = s(&task, "owner");
            let cid = s(&task, "chat");
            if !user(&self.db, uid).is_some_and(|i| self.db["users"][i]["blocked"] != true)
                || chat(&self.db, uid, cid).is_none()
            {
                self.db["messageTasks"][index]["error"] = json!("未发送：账号或会话不可用");
                continue;
            }
            let request = json!({"chat":cid,"text":task["text"]});
            match self.send_message(uid, &request) {
                Ok(_) => {
                    self.db["messageTasks"][index] = Value::Null;
                    sent.push(task);
                }
                Err(error) => self.db["messageTasks"][index]["error"] = json!(error.1),
            }
        }
        // Remove tasks and append their messages in one transaction, then notify.
        self.db["messageTasks"]
            .as_array_mut()
            .unwrap()
            .retain(|t| !t.is_null());
        if let Err(error) = self.save() {
            self.next_message_expiry = 0;
            return Err(error);
        }
        for t in sent {
            self.notify(s(&t, "owner"), s(&t, "chat"));
        }
        Ok(())
    }
}
