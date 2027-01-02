use super::*;
use serde_json::value::RawValue;
use std::collections::HashSet;

pub(super) fn selection(p: &Value) -> ApiResult<Vec<&str>> {
    let ids = arr(&p["ids"]);
    let invalid = || err(400, "请选择 1 至 100 个不同的文件");
    if !(1..=100).contains(&ids.len()) {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    ids.iter()
        .map(|value| {
            value
                .as_str()
                .filter(|id| valid_id(id) && seen.insert(*id))
                .ok_or_else(invalid)
        })
        .collect()
}

#[derive(Default)]
struct References {
    used: HashSet<String>,
    visible: HashMap<String, i64>,
}

impl App {
    fn shared_references(&self, uid: &str) -> References {
        let mut refs = References::default();
        for person in arr(&self.db["users"]) {
            refs.used.insert(s(person, "avatar").to_owned());
        }
        for post in arr(&self.db["posts"]) {
            refs.used.extend(
                arr(&post["files"])
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            );
        }
        if let Some(memes) = self.db["memeFiles"].as_object() {
            for ids in memes.values() {
                refs.used
                    .extend(arr(ids).iter().filter_map(Value::as_str).map(str::to_owned));
            }
        }
        // References in other chats prevent deletion but never grant visibility.
        for chat in arr(&self.db["chats"]) {
            let member = arr(&chat["members"]).iter().any(|id| id == uid);
            for message in arr(&chat["messages"]) {
                for id in message_files(message) {
                    refs.used.insert(id.to_owned());
                    if member && message["revoked"] != true {
                        let latest = refs.visible.entry(id.to_owned()).or_default();
                        *latest = (*latest).max(message["at"].as_i64().unwrap_or_default());
                    }
                }
            }
        }

        refs
    }

    pub(crate) fn detach_personal_files(&mut self, uid: &str) -> Vec<String> {
        let refs = self.shared_references(uid);
        let mut removed = Vec::new();
        self.db["files"]
            .as_object_mut()
            .unwrap()
            .retain(|id, file| {
                if file["owner"] == uid && !refs.used.contains(id) {
                    removed.push(id.clone());
                    return false;
                }
                true
            });
        removed
    }

    pub(crate) fn unlink_personal_files(&self, uid: &str, ids: &Value) -> ApiResult<()> {
        if !user(&self.db, uid).is_some_and(|i| self.db["users"][i]["deleted"] == true) {
            return Err(err(500, "注销清理记录无效"));
        }
        let dir = directory(&self.dir, "files")?;
        let remove = |path| match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_error(e)),
        };
        for id in arr(ids) {
            let id = id
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or_else(|| err(500, "附件编号错误"))?;
            if self.db["files"][id].is_null() {
                remove(dir.join(id))?;
            }
        }
        remove(self.dir.join(format!("prefs-{uid}.json")))
    }

    fn file_references(&self, uid: &str) -> ApiResult<References> {
        let mut refs = self.shared_references(uid);
        // Only the owner's own favorites can pin otherwise unreferenced files.
        // Don't recursively decode unrelated, potentially deeply nested preferences.
        let raw = self.prefs(uid)?;
        let prefs: HashMap<String, &RawValue> = serde_json::from_str(&raw).map_err(internal)?;
        if let Some(stars) = prefs.get("stars") {
            let stars: Value = serde_json::from_str(stars.get()).map_err(internal)?;
            refs.used.extend(
                arr(&stars)
                    .iter()
                    .flat_map(message_files)
                    .map(str::to_owned),
            );
        }
        Ok(refs)
    }

    pub(crate) fn file_center(&self, uid: &str) -> ApiResult<Value> {
        let refs = self.file_references(uid)?;
        let mut files = vec![];
        let (mut used, mut reclaimable) = (0, 0);
        for (id, file) in self.db["files"].as_object().unwrap() {
            let mine = s(file, "owner") == uid;
            let at = refs.visible.get(id);
            if !mine && at.is_none() {
                continue;
            }
            let removable = mine && !refs.used.contains(id);
            let size = file["size"].as_u64().unwrap_or_default();
            if mine {
                used += size;
                if removable {
                    reclaimable += size;
                }
            }
            files.push(
                json!({"id":id,"name":file["name"],"kind":file["kind"],"size":size,
                "mine":mine,"at":at.copied().unwrap_or_default(),"removable":removable}),
            );
        }
        Ok(
            json!({"files":files,"used":used,"quota":self.storage_quota(uid),"reclaimable":reclaimable}),
        )
    }

    pub(crate) fn cleanup_files(&mut self, uid: &str, p: &Value) -> ApiResult<Value> {
        let ids = selection(p)?;
        if ids.iter().any(|id| self.db["files"][*id]["owner"] != uid) {
            return Err(err(404, "找不到附件或没有访问权限"));
        }
        let refs = self.file_references(uid)?;
        if ids.iter().any(|id| refs.used.contains(*id)) {
            return Err(err(409, "文件仍被使用，请刷新后重试"));
        }
        let dir = directory(&self.dir, "files")?;
        let files = self.db["files"].as_object_mut().unwrap();
        let mut freed = 0;
        for id in &ids {
            freed += files.shift_remove(*id).unwrap()["size"]
                .as_u64()
                .unwrap_or_default();
        }
        // Save restores metadata on failure. Only unlink after a durable SQLite and mirror commit.
        self.save()?;
        for id in ids {
            if let Err(e) = fs::remove_file(dir.join(id))
                && e.kind() != std::io::ErrorKind::NotFound
            {
                return Err(io_error(e));
            }
        }
        Ok(json!({"freed":freed}))
    }
}
