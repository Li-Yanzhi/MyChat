package main

import (
	"crypto/rand"
	"errors"
	"math/big"
	"regexp"
	"strings"
	"time"
)

const welcomePoints = 1000
const pointLifetime = int64(24 * time.Hour / time.Millisecond)

var noncePattern = regexp.MustCompile("^[a-zA-Z0-9_-]{16,64}$")

type pointClaim struct {
	User   string `json:"user"`
	Amount int    `json:"amount"`
	At     int64  `json:"at"`
}

// For a request, From is the person asking to be paid. In the other
// three cases From reserves the full amount when creating the order.
type pointOrder struct {
	ID       string       `json:"id"`
	Chat     string       `json:"chat"`
	From     string       `json:"from"`
	Kind     string       `json:"kind"`
	Note     string       `json:"note"`
	Total    int          `json:"total"`
	Count    int          `json:"count"`
	At       int64        `json:"at"`
	Expires  int64        `json:"expires"`
	Eligible []string     `json:"eligible,omitempty"`
	Claims   []pointClaim `json:"claims,omitempty"`
	Closed   string       `json:"closed,omitempty"`
	ClosedAt int64        `json:"closedAt,omitempty"`
}

type orderView struct {
	pointOrder
	Status string `json:"status"`
	Taken  int    `json:"taken"`
	Mine   int    `json:"mine"`
	Refund int    `json:"refund"`
}
type pointWallet struct {
	Balance int                  `json:"balance"`
	Welcome int                  `json:"welcome"`
	Orders  map[string]orderView `json:"orders"`
	next    int64
}

func (o *pointOrder) status(now int64) string {
	if o.Closed != "" {
		return o.Closed
	}
	if len(o.Claims) == o.Count {
		return "completed"
	}
	if now >= o.Expires {
		return "expired"
	}
	return "pending"
}
func (o *pointOrder) packet() bool { return o.Kind == "red" || o.Kind == "lucky" }
func (o *pointOrder) amounts(uid string) (remaining, mine int) {
	remaining = o.Total
	for _, c := range o.Claims {
		remaining -= c.Amount
		if c.User == uid {
			mine = c.Amount
		}
	}
	return
}

// The committed order history is the only balance source. Reading at or
// after expiry releases the unclaimed reservation even across a restart.
func (db *database) wallet(uid string, now int64) pointWallet {
	w := pointWallet{Balance: welcomePoints, Welcome: welcomePoints, Orders: make(map[string]orderView)}
	for id, o := range db.Orders {
		sender := o.From == uid
		if !sender && !contains(o.Eligible, uid) {
			continue
		}
		remaining, mine := o.amounts(uid)
		v := orderView{pointOrder: *o, Status: o.status(now), Taken: len(o.Claims), Mine: mine}
		v.Eligible = nil
		if v.Status == "pending" && (w.next == 0 || o.Expires < w.next) {
			w.next = o.Expires
		}
		if o.Kind == "request" {
			if v.Status == "completed" {
				if sender {
					w.Balance += o.Total
				} else {
					w.Balance -= o.Total
				}
			}
		} else if sender {
			w.Balance -= o.Total
			if v.Status == "expired" || v.Status == "declined" {
				v.Refund = remaining
				w.Balance += remaining
			}
		} else {
			w.Balance += mine
			// Do not reveal the contents of an unopened envelope.
			if o.packet() && mine == 0 {
				v.Total = 0
				v.Claims = nil
			}
		}
		w.Orders[id] = v
	}
	return w
}

// All validation and settlement run under the same lock as the atomic save.
func (db *database) pointAction(uid, action string, in params, now int64) (reply, error) {
	if uid != in.Actor {
		return nil, errors.New("登录账号已变化，请刷新后重新确认")
	}
	c := db.chat(uid, in.Chat)
	if c == nil || len(c.Members) < 2 {
		return nil, errors.New("请在好友或群聊中使用积分")
	}
	if action == "settle" {
		o := db.Orders[in.ID]
		if o == nil || o.Chat != c.ID {
			return nil, errors.New("交易不存在")
		}
		return db.settle(uid, o, in.Kind, now)
	}
	if !noncePattern.MatchString(in.ID) {
		return nil, errors.New("缺少有效的请求编号")
	}
	id := "m_" + tokenDigest(uid+":"+in.ID)
	note := strings.TrimSpace(in.Text)
	if prev := db.Orders[id]; prev != nil {
		if prev.From == uid && prev.Chat == c.ID && prev.Kind == in.Kind && prev.Total == in.Amount && prev.Count == in.Count && prev.Note == note {
			return reply{"id": id}, nil
		}
		return nil, errors.New("请求编号已使用，请重新发起")
	}
	if !validString(note, 60) || strings.ContainsAny(note, "\n\r") {
		return nil, errors.New("请使用 60 字以内的单行留言")
	}
	if in.Amount < 1 || in.Amount > 1000000 {
		return nil, errors.New("请输入 1 至 1,000,000 之间的整数积分")
	}
	if in.Count < 1 || in.Count >= len(c.Members) || in.Count > in.Amount {
		return nil, errors.New("份数不能超过可领取人数，每份至少 1 积分")
	}
	switch in.Kind {
	case "transfer", "request":
		if c.Leader != "" || len(c.Members) != 2 || in.Count != 1 {
			return nil, errors.New("转账和收款仅支持好友单聊")
		}
	case "red":
		if in.Amount%in.Count != 0 {
			return nil, errors.New("普通红包总积分须能被份数整除")
		}
	case "lucky":
		if len(c.Members) < 3 {
			return nil, errors.New("拼手气红包仅支持群聊")
		}
	default:
		return nil, errors.New("未知积分操作")
	}
	if in.Kind != "request" && db.wallet(uid, now).Balance < in.Amount {
		return nil, errors.New("可用积分不足")
	}
	o := &pointOrder{ID: id, Chat: c.ID, Kind: in.Kind, From: uid, Note: note, Total: in.Amount, Count: in.Count, At: now, Expires: now + pointLifetime}
	for _, member := range c.Members {
		if member == uid {
			continue
		}
		if c.Leader == "" && len(c.Members) == 2 && !db.Cloud.friends(uid, member) {
			return nil, errors.New("仅可发送给好友")
		}
		o.Eligible = append(o.Eligible, member)
	}
	if db.Orders == nil {
		db.Orders = make(map[string]*pointOrder)
	}
	db.Orders[id] = o
	c.Messages = append(c.Messages, message{ID: id, From: uid, At: now, Kind: "points", Text: note})
	return reply{"id": id}, nil
}

func (db *database) settle(uid string, o *pointOrder, op string, now int64) (reply, error) {
	if op == "cancel" && o.Kind == "request" && uid == o.From {
		if o.status(now) != "pending" {
			return nil, errors.New("收款已结束")
		}
		o.Closed = "cancelled"
		o.ClosedAt = now
		return reply{"id": o.ID}, nil
	}
	if !contains(o.Eligible, uid) {
		return nil, errors.New("你不能处理这笔交易")
	}
	remaining, mine := o.amounts(uid)
	if (op == "collect" && o.Kind != "request" || op == "pay" && o.Kind == "request") && mine > 0 {
		return reply{"id": o.ID, "amount": mine}, nil
	}
	if o.status(now) != "pending" {
		return nil, errors.New("交易已结束，请查看详情")
	}
	if op == "decline" && !o.packet() {
		o.Closed = "declined"
		o.ClosedAt = now
		return reply{"id": o.ID}, nil
	}
	if o.Kind == "request" {
		if op != "pay" {
			return nil, errors.New("请确认支付积分")
		}
		if db.wallet(uid, now).Balance < o.Total {
			return nil, errors.New("可用积分不足")
		}
	} else if op != "collect" {
		return nil, errors.New("请选择领取操作")
	}
	n := o.Count - len(o.Claims)
	amount := remaining / n
	if o.Kind == "lucky" && n > 1 {
		upper := min(remaining-n+1, remaining*2/n)
		r, err := rand.Int(rand.Reader, big.NewInt(int64(upper)))
		if err != nil {
			return nil, errors.New("拆红包失败，请重试")
		}
		amount = 1 + int(r.Int64())
	}
	o.Claims = append(o.Claims, pointClaim{User: uid, At: now, Amount: amount})
	return reply{"id": o.ID, "amount": amount}, nil
}
