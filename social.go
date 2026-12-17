package main

import (
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
)

func (db *database) upgradeGroups() {
	// Legacy records stored the founding account first and no owner field.
	for i := range db.Chats {
		c := &db.Chats[i]
		if c.Leader == "" && len(c.Members) > 2 {
			c.Leader = c.Members[0]
		}
	}
}
func (db *database) manageGroup(uid string, in params) (reply, error) {
	c := db.chat(uid, in.Chat)
	if c == nil || c.Leader == "" {
		return nil, errors.New("群聊不存在或已退出")
	}
	if uid != c.Leader && in.Kind != "leave" {
		return nil, errors.New("只有群主可以操作")
	}
	switch in.Kind {
	case "notice":
		if !validString(in.Text, 500) {
			return nil, errors.New("公告最多 500 字")
		}
		c.Notice = strings.TrimSpace(in.Text)
	case "transfer":
		if !contains(c.Members, in.ID) || in.ID == uid {
			return nil, errors.New("请选择其他群成员")
		}
		c.Leader = in.ID
	case "leave", "remove":
		target := in.ID
		if in.Kind == "leave" {
			target = uid
		}
		if target == c.Leader {
			return nil, errors.New("群主请先转让群主或解散群聊")
		}
		i := slices.Index(c.Members, target)
		if i < 0 {
			return nil, errors.New("该成员不在群内")
		}
		c.Members = slices.Delete(c.Members, i, i+1)
	case "dissolve":
		c.Members = nil
	default:
		return nil, errors.New("无效的群操作")
	}
	if in.Kind != "notice" {
		delete(db.GroupLinks, c.ID)
	}
	return reply{"id": c.ID}, nil
}

type groupInvite struct {
	Key   string `json:"key"`
	Until int64  `json:"until"`
}

func (db *database) groupCode(uid, action string, in params, now int64) (reply, error) {
	if action == "groupCode" {
		c := db.chat(uid, in.Chat)
		if c == nil || c.Leader != uid {
			return nil, errors.New("请群主分享入群二维码")
		}
		if db.GroupLinks == nil {
			db.GroupLinks = map[string]groupInvite{}
		}
		link := db.GroupLinks[c.ID]
		if in.Kind == "revoke" {
			delete(db.GroupLinks, c.ID)
			return reply{}, nil
		}
		if link.Until <= now || in.Kind == "reset" {
			link = groupInvite{randomKey(), now + int64(7*24*time.Hour/time.Millisecond)}
			db.GroupLinks[c.ID] = link
		}
		return reply{"key": link.Key, "until": link.Until}, nil
	}
	for i := range db.Chats {
		c := &db.Chats[i]
		link, ok := db.GroupLinks[c.ID]
		if !ok || link.Key != in.ID || link.Until <= now || len(c.Members) == 0 || c.Leader == "" {
			continue
		}
		if action == "previewCode" {
			return reply{"name": c.Name, "count": len(c.Members), "owner": db.user(c.Leader).Name, "joined": contains(c.Members, uid)}, nil
		}
		if !contains(c.Members, uid) {
			c.Members = append(c.Members, uid)
		}
		return reply{"id": c.ID}, nil
	}
	return nil, errors.New("群二维码已失效，请联系群主")
}

// Handles are unique and stable even when two members share a nickname.
var mentionRE = regexp.MustCompile(`(?:^|[^a-zA-Z0-9_])@([a-zA-Z][a-zA-Z0-9_]*)`)

func (db *database) mentions(c *chat, uid, text string) []string {
	wanted := map[string]bool{}
	for _, m := range mentionRE.FindAllStringSubmatch(text, -1) {
		wanted[strings.ToLower(m[1])] = true
	}
	var ids []string
	for _, id := range c.Members {
		if id != uid && wanted[db.user(id).Handle] {
			ids = append(ids, id)
		}
	}
	return ids
}

func (db *database) forwardBatch(uid string, in params, now int64) (reply, error) {
	src, dst := db.chat(uid, in.Chat), db.chat(uid, in.ID)
	if src == nil || dst == nil || len(in.IDs) < 1 || len(in.IDs) > 30 {
		return nil, errors.New("请选择会话和 1 至 30 条消息")
	}
	wanted := map[string]bool{}
	for _, id := range in.IDs {
		wanted[id] = true
	}
	batch := make([]message, 0, len(in.IDs))
	for _, m := range src.Messages {
		if !wanted[m.ID] || m.Revoked {
			continue
		}
		switch m.Kind {
		case "text", "image", "video", "file", "voice":
			batch = append(batch, message{ID: "m_" + randomKey(), From: uid, At: now, Kind: m.Kind, Text: m.Text, File: m.File, Name: m.Name, Size: m.Size})
		}
	}
	if len(batch) != len(in.IDs) {
		return nil, errors.New("有消息重复、已撤回或无法转发，请重新选择")
	}
	dst.Messages = append(dst.Messages, batch...)
	return reply{"count": len(batch)}, nil
}

func (c *chat) findMessage(id string) *message {
	if c != nil {
		for i := range c.Messages {
			if c.Messages[i].ID == id && !c.Messages[i].Revoked {
				return &c.Messages[i]
			}
		}
	}
	return nil
}
func (db *database) react(uid string, in params) (reply, error) {
	m := db.chat(uid, in.Chat).findMessage(in.ID)
	if m == nil || m.Kind == "points" || !slices.Contains([]string{"👍", "❤️", "😂", "😮", "👏", "🎉"}, in.Text) {
		return nil, errors.New("消息或回应无效")
	}
	if m.Reactions == nil {
		m.Reactions = map[string]string{}
	}
	if m.Reactions[uid] == in.Text {
		delete(m.Reactions, uid)
	} else {
		m.Reactions[uid] = in.Text
	}
	return reply{}, nil
}

type groupPoll struct {
	Options []string       `json:"options"`
	Votes   map[string]int `json:"votes"`
	Closed  bool           `json:"closed"`
}

func (db *database) pollAction(uid, action string, in params, now int64) (reply, error) {
	c := db.chat(uid, in.Chat)
	if c == nil || c.Leader == "" {
		return nil, errors.New("仅群聊可投票")
	}
	if action == "poll" {
		title := strings.TrimSpace(in.Text)
		if title == "" || !validString(title, 100) || len(in.Options) < 2 || len(in.Options) > 8 {
			return nil, errors.New("请填写 100 字以内的主题和 2 至 8 个选项")
		}
		var options []string
		for _, raw := range in.Options {
			v := strings.TrimSpace(raw)
			if v == "" || !validString(v, 60) || slices.Contains(options, v) {
				return nil, errors.New("每个选项 1 至 60 字，不能重复")
			}
			options = append(options, v)
		}
		m := message{ID: "m_" + randomKey(), From: uid, At: now, Text: title, Kind: "poll", Poll: &groupPoll{Options: options, Votes: map[string]int{}}}
		c.Messages = append(c.Messages, m)
		return reply{"id": m.ID}, nil
	}
	m := c.findMessage(in.ID)
	if m == nil || m.Poll == nil || m.Poll.Closed {
		return nil, errors.New("投票不存在或已结束")
	}
	p := m.Poll
	if action == "closePoll" {
		if uid != m.From && uid != c.Leader {
			return nil, errors.New("仅发起人或群主可结束投票")
		}
		p.Closed = true
	} else {
		if in.Amount < 1 || in.Amount > len(p.Options) || p.Votes[uid] != 0 {
			return nil, errors.New("选项无效或已投票")
		}
		p.Votes[uid] = in.Amount
	}
	return reply{}, nil
}
