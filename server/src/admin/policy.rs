use super::*;
use subtle::ConstantTimeEq;

const DEFAULT_QUOTA: i64 = 50 << 20;
const MAX_QUOTA: i64 = 1 << 50;

fn default_settings() -> Value {
    json!({
        "registrationEnabled":true,"inviteRequired":false,"maintenance":false,
        "announcement":"","defaultQuotaBytes":DEFAULT_QUOTA,"cpuAlertPercent":90,"diskFreeAlertPercent":10
    })
}

fn valid_settings(settings: &Value) -> bool {
    ["registrationEnabled", "inviteRequired", "maintenance"]
        .iter()
        .all(|k| settings[k].is_boolean())
        && settings["announcement"]
            .as_str()
            .is_some_and(|v| valid(v, 1000))
        && matches!(settings["defaultQuotaBytes"].as_i64(), Some(0..=MAX_QUOTA))
        && ["cpuAlertPercent", "diskFreeAlertPercent"]
            .iter()
            .all(|k| matches!(settings[k].as_i64(), Some(1..=100)))
}

pub(super) fn validate(policy: &Value) -> anyhow::Result<()> {
    if policy.is_null() {
        return Ok(());
    }
    anyhow::ensure!(
        valid_settings(&policy["settings"])
            && policy["roles"].is_object()
            && policy["quotas"].as_object().is_some_and(|map| map
                .values()
                .all(|v| matches!(v.as_i64(), Some(0..=MAX_QUOTA))))
            && policy["audit"].is_array()
            && policy["invitations"].is_array(),
        "管理策略格式无效"
    );
    Ok(())
}

fn active_invitation(item: &Value, time: OffsetDateTime) -> bool {
    item["remaining"].as_i64().is_some_and(|n| n > 0)
        && OffsetDateTime::parse(s(item, "expiresAt"), &Rfc3339).is_ok_and(|expiry| expiry > time)
}

fn public_invitation(item: &Value) -> Value {
    json!({"id":item["id"],"expiresAt":item["expiresAt"],"uses":item["uses"],"remaining":item["remaining"]})
}

impl App {
    // Keep policy, audit events and invitation redemptions in the same transaction as the account.
    fn policy_mut(&mut self) -> &mut Value {
        let policy = &mut self.db["administration"];
        if policy.is_null() {
            *policy = json!({"settings":default_settings(),"roles":{},"quotas":{},"audit":[],"invitations":[]});
        }
        policy
    }

    pub(super) fn update_ai(&mut self, actor: &str, input: &Value) -> ApiResult<Value> {
        let service = s(input, "service");
        let config = ai::configure(self, input)?;
        let previous = self.policy_mut()["ai"][service].take();
        self.policy_mut()["ai"][service] = config.clone();
        let detail = if config["enabled"] == true {
            "已启用"
        } else {
            "已关闭"
        };
        self.record_audit(actor, "ai", service, detail);
        if let Err(error) = self.save() {
            ai::discard_key(self, &config, &previous);
            return Err(error);
        }
        ai::discard_key(self, &previous, &config);
        Ok(ai::settings(self))
    }

    pub(super) fn settings(&self) -> Value {
        self.db["administration"]
            .get("settings")
            .cloned()
            .unwrap_or_else(default_settings)
    }

    pub(crate) fn site(&self) -> Value {
        let settings = &self.db["administration"]["settings"];
        json!({
            "registrationEnabled":settings["registrationEnabled"] != false,
            "inviteRequired":settings["inviteRequired"] == true,
            "maintenance":self.maintenance(),"announcement":s(settings,"announcement")
        })
    }

    pub(crate) fn maintenance(&self) -> bool {
        self.db["administration"]["settings"]["maintenance"] == true
    }

    pub(crate) fn in_maintenance(&self, uid: &str) -> bool {
        self.maintenance() && !self.ops.admins.contains(uid)
    }

    pub(crate) fn storage_quota(&self, uid: &str) -> i64 {
        let policy = &self.db["administration"];
        policy["quotas"][uid]
            .as_i64()
            .or_else(|| policy["settings"]["defaultQuotaBytes"].as_i64())
            .unwrap_or(DEFAULT_QUOTA)
    }

    pub(crate) fn role(&self, uid: &str) -> &'static str {
        if self.ops.admins.contains(uid) {
            return "admin";
        }
        match s(&self.db["administration"]["roles"], uid) {
            "monitor" => "monitor",
            "moderator" => "moderator",
            _ => "user",
        }
    }

    pub(super) fn record_audit(&mut self, actor: &str, action: &str, target: &str, detail: &str) {
        let audit = self.policy_mut()["audit"].as_array_mut().unwrap();
        audit.push(json!({"at":sampled_at(),"actor":actor,"action":action,"target":target,"detail":detail}));
        if audit.len() > 500 {
            audit.drain(..audit.len() - 500);
        }
    }

    pub(super) fn update_settings(&mut self, actor: &str, input: &Value) -> ApiResult<Value> {
        let previous = self.settings();
        let mut settings = previous.clone();
        for (field, value) in settings.as_object_mut().unwrap() {
            let next = &input[field.to_ascii_lowercase()];
            if !next.is_null() {
                *value = next.clone();
            }
        }
        if let Some(text) = settings["announcement"].as_str() {
            settings["announcement"] = json!(text.trim());
        }
        if !valid_settings(&settings) {
            return Err(err(
                400,
                "公告最多 1000 字，配额应为 0–1 PiB，告警阈值应为 1–100%",
            ));
        }
        if previous == settings {
            return Ok(previous);
        }
        let mut changes = Vec::new();
        for (field, on, off) in [
            ("registrationEnabled", "开放注册", "关闭注册"),
            ("inviteRequired", "需邀请码", "无需邀请码"),
            ("maintenance", "开始维护", "结束维护"),
        ] {
            if settings[field] != previous[field] {
                changes.push(if settings[field] == true { on } else { off }.to_owned());
            }
        }
        if settings["announcement"] != previous["announcement"] {
            changes.push(
                if settings["announcement"] == "" {
                    "撤下公告"
                } else {
                    "发布公告"
                }
                .to_owned(),
            );
        }
        if settings["defaultQuotaBytes"] != previous["defaultQuotaBytes"] {
            changes.push(format!("默认配额 {} B", settings["defaultQuotaBytes"]));
        }
        if settings["cpuAlertPercent"] != previous["cpuAlertPercent"]
            || settings["diskFreeAlertPercent"] != previous["diskFreeAlertPercent"]
        {
            changes.push(format!(
                "CPU {}% / 磁盘可用 {}%",
                settings["cpuAlertPercent"], settings["diskFreeAlertPercent"]
            ));
        }
        self.policy_mut()["settings"] = settings.clone();
        self.record_audit(actor, "settings", "", &changes.join("，"));
        self.save()?;
        Ok(settings)
    }

    fn account_access(&self, id: &str, used: i64) -> Value {
        json!({"id":id,"role":self.role(id),"usedBytes":used,"quotaBytes":self.storage_quota(id),
            "inheritQuota":self.db["administration"]["quotas"][id].is_null()})
    }

    pub(super) fn all_access(&self) -> Value {
        let mut usage = HashMap::new();
        for file in self.db["files"].as_object().unwrap().values() {
            *usage.entry(s(file, "owner")).or_insert(0i64) +=
                file["size"].as_i64().unwrap_or_default();
        }
        Value::Array(
            self.db["cloud"]["Logins"]
                .as_object()
                .unwrap()
                .values()
                .map(|login| {
                    let id = s(login, "UID");
                    self.account_access(id, usage.get(id).copied().unwrap_or_default())
                })
                .collect(),
        )
    }

    pub(super) fn update_access(&mut self, actor: &str, input: &Value) -> ApiResult<Value> {
        let id = s(input, "id");
        let role = input["role"].as_str();
        let quota = input["quotabytes"].as_i64();
        let inherit = input["inheritquota"] == true;
        if id.is_empty()
            || !input["role"].is_null() && !matches!(role, Some("user" | "monitor" | "moderator"))
            || !input["quotabytes"].is_null() && !matches!(quota, Some(0..=MAX_QUOTA))
            || input.get("inheritquota").is_some_and(|v| !v.is_boolean())
            || inherit && quota.is_some()
            || role.is_none() && quota.is_none() && !inherit
        {
            return Err(err(400, "请选择有效的角色或存储配额"));
        }
        if self.ops.admins.contains(id) {
            return Err(err(403, "不能在后台更改管理员账号"));
        }
        if !self.db["cloud"]["Logins"]
            .as_object()
            .unwrap()
            .values()
            .any(|login| s(login, "UID") == id)
        {
            return Err(err(404, "未找到注册账号"));
        }
        let policy = self.policy_mut();
        let mut changes = vec![];
        if let Some(role) = role {
            if role == "user" {
                policy["roles"].as_object_mut().unwrap().remove(id);
            } else {
                policy["roles"][id] = json!(role);
            }
            changes.push(format!("角色 {role}"));
        }
        if inherit {
            policy["quotas"].as_object_mut().unwrap().remove(id);
            changes.push("使用默认配额".to_owned());
        } else if let Some(quota) = quota {
            policy["quotas"][id] = json!(quota);
            changes.push(format!("配额 {quota} B"));
        }
        self.record_audit(actor, "access", id, &changes.join("，"));
        self.save()?;
        let used = self.db["files"]
            .as_object()
            .unwrap()
            .values()
            .filter(|f| f["owner"] == id)
            .filter_map(|f| f["size"].as_i64())
            .sum();
        Ok(self.account_access(id, used))
    }

    pub(crate) fn check_registration(&self, code: &str) -> ApiResult<Option<usize>> {
        let policy = &self.db["administration"];
        if policy["settings"]["registrationEnabled"] == false {
            return Err(err(403, "暂未开放注册"));
        }
        if policy["settings"]["inviteRequired"] != true {
            return Ok(None);
        }
        let hash = digest(code.trim());
        let time = OffsetDateTime::now_utc();
        arr(&policy["invitations"])
            .iter()
            .position(|item| {
                bool::from(s(item, "hash").as_bytes().ct_eq(hash.as_bytes()))
                    && active_invitation(item, time)
            })
            .map(Some)
            .ok_or_else(|| err(403, "注册邀请码无效、已过期或已用完"))
    }

    pub(crate) fn redeem_invitation(&mut self, uid: &str, index: usize) {
        let item = &mut self.db["administration"]["invitations"][index];
        item["remaining"] = json!(item["remaining"].as_i64().unwrap() - 1);
        let id = s(item, "id").to_owned();
        self.record_audit(uid, "redeem", &id, "");
    }

    pub(super) fn invitations(&self) -> Value {
        Value::Array(
            arr(&self.db["administration"]["invitations"])
                .iter()
                .map(public_invitation)
                .collect(),
        )
    }

    pub(super) fn issue_invitation(&mut self, actor: &str, input: &Value) -> ApiResult<Value> {
        let uses = input["uses"].as_i64().unwrap_or_default();
        let hours = input["hours"].as_i64().unwrap_or_default();
        if !(1..=500).contains(&uses) || !(1..=720).contains(&hours) {
            return Err(err(400, "使用次数限 1–500 次，有效期为 1–720 小时"));
        }
        let time = OffsetDateTime::now_utc();
        let list = self.policy_mut()["invitations"].as_array_mut().unwrap();
        if list
            .iter()
            .filter(|item| active_invitation(item, time))
            .count()
            >= 100
        {
            return Err(err(409, "最多保留 100 个有效邀请码"));
        }
        list.retain(|item| active_invitation(item, time));
        let id = key();
        let code = key();
        let expiry = (time + time::Duration::hours(hours))
            .format(&Rfc3339)
            .unwrap();
        let item =
            json!({"id":id,"hash":digest(&code),"expiresAt":expiry,"uses":uses,"remaining":uses});
        let mut result = public_invitation(&item);
        result["code"] = json!(code);
        list.push(item);
        self.record_audit(actor, "invite", &id, &format!("{uses} 次 / {hours} 小时"));
        self.save()?;
        Ok(result)
    }

    pub(super) fn revoke_invitation(&mut self, actor: &str, id: &str) -> ApiResult<Value> {
        let index = arr(&self.db["administration"]["invitations"])
            .iter()
            .position(|item| item["id"] == id)
            .ok_or_else(|| err(404, "未找到邀请码"))?;
        self.policy_mut()["invitations"]
            .as_array_mut()
            .unwrap()
            .remove(index);
        self.record_audit(actor, "revoke", id, "");
        self.save()?;
        Ok(json!({"ok":true}))
    }
}
