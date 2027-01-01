use super::*;
use messaging::bad;

const WELCOME: i64 = 1000;

fn number(v: &Value, k: &str) -> i64 {
    v[k].as_i64().unwrap_or_default()
}
fn packet(o: &Value) -> bool {
    matches!(s(o, "kind"), "red" | "lucky")
}
fn status(o: &Value, time: i64) -> &str {
    if !s(o, "closed").is_empty() {
        s(o, "closed")
    } else if arr(&o["claims"]).len() as i64 == number(o, "count") {
        "completed"
    } else if time >= number(o, "expires") {
        "expired"
    } else {
        "pending"
    }
}
fn amounts(o: &Value, uid: &str) -> (i64, i64) {
    let mut left = number(o, "total");
    let mut mine = 0;
    for claim in arr(&o["claims"]) {
        let amount = number(claim, "amount");
        left -= amount;
        if claim["user"] == uid {
            mine = amount;
        }
    }
    (left, mine)
}
fn eligible(o: &Value, uid: &str) -> bool {
    arr(&o["eligible"]).iter().any(|v| v == uid)
}

impl App {
    pub fn wallet(&self, uid: &str, time: i64) -> (Value, i64) {
        let mut orders = json!({});
        let (balance, next) = self.balance(uid, time, Some(&mut orders));
        (
            json!({"balance":balance,"welcome":WELCOME,"orders":orders}),
            next,
        )
    }

    fn balance(&self, uid: &str, time: i64, mut views: Option<&mut Value>) -> (i64, i64) {
        let mut balance = WELCOME;
        let mut next = 0;
        for (id, o) in self.db["pointOrders"].as_object().unwrap() {
            let sender = o["from"] == uid;
            if !sender && !eligible(o, uid) {
                continue;
            }
            let (left, mine) = amounts(o, uid);
            let status = status(o, time);
            let expires = number(o, "expires");
            if status == "pending" && (next == 0 || expires < next) {
                next = expires;
            }
            let total = number(o, "total");
            let mut refund = 0;
            if o["kind"] == "request" {
                if status == "completed" {
                    balance += if sender { total } else { -total };
                }
            } else if sender {
                if matches!(status, "expired" | "declined") {
                    refund = left;
                }
                balance += refund - total;
            } else {
                balance += mine;
            }
            if let Some(map) = views.as_deref_mut() {
                let hidden = !sender && packet(o) && mine == 0;
                let taken = arr(&o["claims"]).len();
                let mut view = json!({"id":id,"chat":o["chat"],"from":o["from"],"kind":o["kind"],"note":o["note"],
                    "total":if hidden{0}else{total},"count":o["count"],"at":o["at"],"expires":expires,
                    "status":status,"taken":taken,"mine":mine,"refund":refund});
                if !hidden && taken > 0 {
                    view["claims"] = o["claims"].clone();
                }
                if !s(o, "closed").is_empty() {
                    view["closed"] = o["closed"].clone();
                }
                if number(o, "closedAt") != 0 {
                    view["closedAt"] = o["closedAt"].clone();
                }
                map[id] = view;
            }
        }
        (balance, next)
    }

    pub fn points(&mut self, action: &str, uid: &str, p: &Value) -> ApiResult<Value> {
        if p["actor"] != uid {
            return Err(bad("登录账号已变化，请刷新后重新确认"));
        }
        let cid = s(p, "chat");
        let i = chat(&self.db, uid, cid)
            .filter(|i| arr(&self.db["chats"][*i]["members"]).len() >= 2)
            .ok_or_else(|| bad("请在好友或群聊中使用积分"))?;
        let time = now();
        let token = s(p, "id");
        let kind = s(p, "kind");
        if action == "settle" {
            if self.db["pointOrders"][token]["chat"] != cid {
                return Err(bad("交易不存在"));
            }
            return self.settle(uid, token, kind, time);
        }
        if !nonce(token) {
            return Err(bad("缺少有效的请求编号"));
        }
        let id = format!("m_{}", digest(&format!("{uid}:{token}")));
        let note = s(p, "text").trim();
        let old = &self.db["pointOrders"][&id];
        if !old.is_null() {
            if old["from"] == uid
                && old["chat"] == cid
                && old["kind"] == kind
                && old["total"] == p["amount"]
                && old["count"] == p["count"]
                && old["note"] == note
            {
                return Ok(json!({"id":id}));
            }
            return Err(bad("请求编号已使用，请重新发起"));
        }
        if !valid(note, 60) || note.contains(['\n', '\r']) {
            return Err(bad("请使用 60 字以内的单行留言"));
        }
        let total = number(p, "amount");
        let count = number(p, "count");
        let c = &self.db["chats"][i];
        let members = arr(&c["members"]);
        if !(1..=1_000_000).contains(&total) {
            return Err(bad("请输入 1 至 1,000,000 之间的整数积分"));
        }
        if count < 1 || count >= members.len() as i64 || count > total {
            return Err(bad("份数不能超过可领取人数，每份至少 1 积分"));
        }
        let direct = s(c, "leader").is_empty() && members.len() == 2;
        match kind {
            "transfer" | "request" if !direct || count != 1 => {
                return Err(bad("转账和收款仅支持好友单聊"));
            }
            "red" if total % count != 0 => return Err(bad("普通红包总积分须能被份数整除")),
            "lucky" if members.len() < 3 => return Err(bad("拼手气红包仅支持群聊")),
            "transfer" | "request" | "red" | "lucky" => (),
            _ => return Err(bad("未知积分操作")),
        }
        if kind != "request" && self.balance(uid, time, None).0 < total {
            return Err(bad("可用积分不足"));
        }
        let peers: Vec<_> = members.iter().filter(|m| *m != uid).cloned().collect();
        if direct
            && peers
                .iter()
                .any(|m| !friends(&self.db, uid, m.as_str().unwrap()))
        {
            return Err(bad("仅可发送给好友"));
        }
        self.db["pointOrders"][&id] = json!({"id":id,"chat":cid,"kind":kind,"from":uid,"note":note,"total":total,"count":count,"at":time,"expires":time+86_400_000,"eligible":peers,"claims":[]});
        self.db["chats"][i]["messages"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":id,"from":uid,"at":time,"kind":"points","text":note}));
        Ok(json!({"id":id}))
    }

    fn settle(&mut self, uid: &str, id: &str, op: &str, time: i64) -> ApiResult<Value> {
        let o = &self.db["pointOrders"][id];
        let request = o["kind"] == "request";
        if op == "cancel" && request && o["from"] == uid {
            if status(o, time) != "pending" {
                return Err(bad("收款已结束"));
            }
            self.db["pointOrders"][id]["closed"] = json!("cancelled");
            self.db["pointOrders"][id]["closedAt"] = json!(time);
            return Ok(json!({"id":id}));
        }
        if !eligible(o, uid) {
            return Err(bad("你不能处理这笔交易"));
        }
        let (left, mine) = amounts(o, uid);
        let expected = if request { "pay" } else { "collect" };
        if op == expected && mine > 0 {
            return Ok(json!({"id":id,"amount":mine}));
        }
        if status(o, time) != "pending" {
            return Err(bad("交易已结束，请查看详情"));
        }
        if op == "decline" && !packet(o) {
            self.db["pointOrders"][id]["closed"] = json!("declined");
            self.db["pointOrders"][id]["closedAt"] = json!(time);
            return Ok(json!({"id":id}));
        }
        if op != expected {
            return Err(bad(if request {
                "请确认支付积分"
            } else {
                "请选择领取操作"
            }));
        }
        if request && self.balance(uid, time, None).0 < number(o, "total") {
            return Err(bad("可用积分不足"));
        }
        let shares = number(o, "count") - arr(&o["claims"]).len() as i64;
        if shares < 1 || left < shares {
            return Err(bad("交易数据无效"));
        }
        let amount = if o["kind"] == "lucky" && shares > 1 {
            rand::random_range(1..=(left - shares + 1).min(left * 2 / shares))
        } else {
            left / shares
        };
        self.db["pointOrders"][id]["claims"]
            .as_array_mut()
            .unwrap()
            .push(json!({"user":uid,"at":time,"amount":amount}));
        Ok(json!({"id":id,"amount":amount}))
    }
}
