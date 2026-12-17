package main

import "errors"

// Both watermarks count messages from the start of the append-only conversation.
// Hidden receipts still sync between the account's own devices.
type receipt struct {
	Delivered int `json:"delivered"`
	Read      int `json:"read"`
}
type acknowledgement struct {
	Chat string `json:"chat"`
	receipt
}

func publicReceipts(c chat, uid string, private map[string]bool) map[string]receipt {
	out := map[string]receipt{}
	for id, r := range c.Receipts {
		if !contains(c.Members, id) {
			continue
		}
		if id != uid && private[id] {
			r.Read = 0
		}
		out[id] = r
	}
	return out
}
func (db *database) ack(uid string, in params) (bool, error) {
	if in.Actor != uid || len(in.Acks) > 100 {
		return false, errors.New("回执账号或数量错误")
	}
	for _, v := range in.Acks {
		c := db.chat(uid, v.Chat)
		if c == nil || v.Read < 0 || v.Delivered < v.Read || v.Delivered > len(c.Messages) {
			return false, errors.New("无效的消息进度")
		}
	}
	changed := false
	for _, v := range in.Acks {
		c := db.chat(uid, v.Chat)
		old := c.Receipts[uid]
		next := receipt{max(old.Delivered, v.Delivered), max(old.Read, v.Read)}
		if old == next {
			continue
		}
		if c.Receipts == nil {
			c.Receipts = map[string]receipt{}
		}
		c.Receipts[uid] = next
		changed = true
	}
	return changed, nil
}
