use super::*;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;

mod media;
use media::Peer;
pub(crate) use media::websocket;

const MAX_SIGNALS: usize = 64;
const MAX_SIGNAL_BYTES: usize = 16 << 20;
const SIGNAL_LIFETIME: i64 = 60_000;

struct Signal {
    event: Value,
    at: i64,
    bytes: usize,
}

struct Pair {
    users: [String; 2],
    sessions: [Option<String>; 2],
    invited: i64,
    relay: Option<[Option<Arc<Peer>>; 2]>,
}

impl Pair {
    fn accepted(&self) -> bool {
        self.sessions[1].is_some()
    }

    fn side(&self, uid: &str) -> Option<usize> {
        self.users.iter().position(|id| id == uid)
    }
}

#[derive(Default)]
pub(crate) struct Calls {
    callable: HashSet<String>,
    pairs: HashMap<String, Pair>,
    inboxes: HashMap<String, VecDeque<Signal>>,
    signal_bytes: usize,
    meetings: HashMap<String, BTreeMap<u8, Arc<Peer>>>,
}

impl App {
    pub(crate) fn advertise(&mut self, uid: &str, enabled: bool) {
        let changed = if enabled {
            self.calls.callable.insert(uid.to_owned())
        } else {
            self.calls.callable.remove(uid)
        };
        if changed {
            self.bump();
        }
    }

    pub(crate) fn callable(&self, uid: &str) -> bool {
        self.calls.callable.contains(uid)
    }

    pub(crate) fn meeting_count(&self, chat: &str) -> usize {
        self.calls.meetings.get(chat).map_or(0, BTreeMap::len)
    }

    pub(crate) fn expire_calls(&mut self) {
        let cutoff = now() - SIGNAL_LIFETIME;
        let calls = &mut self.calls;
        calls.callable.retain(|id| self.last_seen.contains_key(id));
        calls.pairs.retain(|_, pair| {
            (pair.accepted() || pair.invited > cutoff)
                && pair.users.iter().all(|id| self.last_seen.contains_key(id))
        });
        calls.inboxes.retain(|_, queue| {
            while queue.front().is_some_and(|item| item.at <= cutoff) {
                calls.signal_bytes -= queue.pop_front().unwrap().bytes;
            }
            !queue.is_empty()
        });
    }

    pub(crate) fn signals_for(&self, uid: &str) -> Value {
        let cutoff = now() - SIGNAL_LIFETIME;
        Value::Array(
            self.calls
                .inboxes
                .get(uid)
                .into_iter()
                .flatten()
                .filter(|item| item.at > cutoff)
                .map(|item| item.event.clone())
                .collect(),
        )
    }

    pub(crate) fn signal(&mut self, uid: &str, session: &str, p: &Value) -> ApiResult<Value> {
        let to = s(p, "to");
        let id = s(p, "call");
        let kind = s(p, "type");
        let cloud = !self.db["cloud"].is_null();
        if cloud && !friends(&self.db, uid, to) {
            return Err(err(403, "仅限好友或会话成员使用"));
        }
        if to == uid
            || user(&self.db, to).is_none()
            || !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(err(400, "通话对象或编号无效"));
        }
        let empty = json!({});
        let data = p.get("data").unwrap_or(&empty);
        if !data.is_object() {
            return Err(err(400, "通话参数必须是 JSON 对象"));
        }

        self.expire_calls();
        let at = now();
        let bytes = data.to_string().len();
        let evicted = self
            .calls
            .inboxes
            .get(to)
            .filter(|queue| queue.len() == MAX_SIGNALS)
            .and_then(|queue| queue.front())
            .map_or(0, |item| item.bytes);
        let total = self.calls.signal_bytes + bytes - evicted;
        if total > MAX_SIGNAL_BYTES {
            return Err(err(400, "通话服务繁忙，请稍后再试"));
        }

        if kind == "invite" {
            if self.calls.pairs.contains_key(id) {
                return Err(err(400, "通话编号已使用"));
            }
            if !privacy::show_presence(&self.db, uid, to)
                || !self.callable(uid)
                || !self.callable(to)
            {
                return Err(err(400, "当前设备或对方暂时无法接听通话"));
            }
            if self
                .calls
                .pairs
                .values()
                .filter(|pair| pair.users[0] == uid)
                .count()
                >= 4
            {
                return Err(err(400, "请先结束已有通话"));
            }
            self.calls.pairs.insert(
                id.to_owned(),
                Pair {
                    users: [uid.to_owned(), to.to_owned()],
                    sessions: [Some(session.to_owned()), None],
                    invited: at,
                    relay: None,
                },
            );
        } else {
            let missing = || err(400, "通话不存在或已结束");
            let pair = self.calls.pairs.get_mut(id).ok_or_else(missing)?;
            let side = pair
                .side(uid)
                .filter(|&side| pair.users[1 - side] == to)
                .ok_or_else(missing)?;
            if pair.sessions[side]
                .as_deref()
                .is_some_and(|bound| bound != session)
            {
                return Err(err(400, "通话已在另一台设备上处理"));
            }
            match kind {
                "accept" => {
                    if side != 1 {
                        return Err(err(400, "只有接听方可接受邀请"));
                    }
                    if pair.accepted() {
                        return Err(err(400, "通话已接听"));
                    }
                    pair.sessions[1] = Some(session.to_owned());
                }
                "offer" | "answer" | "ice" => {}
                "relay" => {
                    if !pair.accepted() || !cloud {
                        return Err(err(400, "通话未接听或不支持中继"));
                    }
                    pair.relay.get_or_insert([None, None]);
                }
                "reject" | "busy" | "end" => {
                    if kind != "end" && pair.accepted() {
                        return Err(err(400, "通话已接听"));
                    }
                    self.calls.pairs.remove(id);
                }
                _ => return Err(err(400, "不支持的通话操作")),
            }
        }
        self.bump();
        self.calls.signal_bytes = total;
        let queue = self.calls.inboxes.entry(to.to_owned()).or_default();
        if queue.len() == MAX_SIGNALS {
            queue.pop_front();
        }
        queue.push_back(Signal {
            event: json!({"from":uid,"call":id,"type":kind,"data":data,"seq":self.version}),
            at,
            bytes,
        });
        Ok(json!({"seq":self.version}))
    }
}
