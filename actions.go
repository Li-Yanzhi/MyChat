package main

import (
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
)

type params struct {
	Subscription pushDevice        `json:"subscription"`
	Password     string            `json:"password"`
	Code         string            `json:"code"`
	Secret       string            `json:"secret"`
	Audience     []string          `json:"audience"`
	Acks         []acknowledgement `json:"acks"`
	Options      []string          `json:"options"`
	IDs          []string          `json:"ids"`
	Region       string            `json:"region"`
	Gender       string            `json:"gender"`
	callInput
	Actor   string   `json:"actor"`
	Amount  int      `json:"amount"`
	Count   int      `json:"count"`
	ID      string   `json:"id"`
	Enabled *bool    `json:"enabled"`
	Name    *string  `json:"name"`
	Avatar  string   `json:"avatar"`
	Bio     string   `json:"bio"`
	Members []string `json:"members"`
	Add     []string `json:"add"`
	Chat    string   `json:"chat"`
	Text    string   `json:"text"`
	Kind    string   `json:"kind"`
	Reply   string   `json:"reply"`
	File    string   `json:"file"`
	Files   []string `json:"files"`
}

var avatarName = regexp.MustCompile(`^[A-Za-z0-9-]{1,40}$`)

// Validate an operation before changing any state. Caller commits under mu.
func (a *app) mutate(uid, action string, in params) (reply, error) {
	db := &a.db
	now := time.Now().UnixMilli()
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	if !validString(in.Text, maxText) {
		return nil, errors.New("消息请控制在 16000 个字符以内")
	}
	switch action {
	case "securitySetup", "recoveryCodes", "setOTP", "registerKey", "disableOTP":
		return db.securityAction(uid, action, in)
	case "points", "settle":
		return db.pointAction(uid, action, in, now)
	case "friend", "answerFriend":
		if db.Cloud == nil {
			return nil, errors.New("请登录云端")
		}
		return db.friendAction(uid, action, in)
	case "profile":
		if name == "" || !validString(name, 40) || strings.ContainsAny(name, "\r\n") {
			return nil, errors.New("昵称需为 1 至 40 个字符")
		}
		if !validString(in.Bio, 160) {
			return nil, errors.New("个性签名不能超过 160 个字符")
		}
		if in.Avatar == "" {
			in.Avatar = "a2"
		}
		if !avatarName.MatchString(in.Avatar) {
			f, ok := db.readable(uid, in.Avatar)
			if uid == "" || !ok || f.Kind != "image" {
				return nil, errors.New("头像无效")
			}
		}
		if !validString(in.Region, 48) || strings.ContainsAny(in.Region, "\r\n") || !slices.Contains([]string{"", "男", "女", "其他"}, in.Gender) {
			return nil, errors.New("请检查地区和性别")
		}
		u := db.user(uid)
		u.Region = strings.TrimSpace(in.Region)
		u.Gender = in.Gender
		u.Name, u.Avatar, u.Bio = name, in.Avatar, in.Bio
	case "groupCode", "joinCode", "previewCode":
		return db.groupCode(uid, action, in, now)
	case "group":
		return db.manageGroup(uid, in)
	case "chat", "edit":
		if !validString(name, 120) {
			return nil, errors.New("群聊名称不能超过 120 个字符")
		}
		if action == "chat" {
			members, err := db.addMembers([]string{uid}, in.Members)
			if err != nil {
				return nil, err
			}
			return reply{"id": db.makeChat(members, name)}, nil
		}
		c := db.chat(uid, in.Chat)
		if c == nil {
			return nil, errors.New("会话不存在或没有权限")
		}
		if c.Leader != "" && c.Leader != uid {
			return nil, errors.New("仅群主可以修改群聊")
		}
		members, err := db.addMembers(c.Members, in.Add)
		if err != nil {
			return nil, err
		}
		// A direct chat's history always stays private when creating a group.
		if c.Leader == "" {
			if len(members) == len(c.Members) {
				return nil, errors.New("请添加新成员")
			}
			members = append([]string{uid}, slices.DeleteFunc(members, func(id string) bool { return id == uid })...)
			return reply{"id": db.makeChat(members, name)}, nil
		}
		c.Members = members
		if in.Name != nil {
			c.Name = name
		}
		return reply{"id": c.ID}, nil
	case "poll", "vote", "closePoll":
		return db.pollAction(uid, action, in, now)
	case "react":
		return db.react(uid, in)
	case "forwardBatch":
		return db.forwardBatch(uid, in, now)
	case "readPrivacy":
		if in.Enabled == nil {
			return nil, errors.New("缺少设置")
		}
		if db.ReadPrivate == nil {
			db.ReadPrivate = map[string]bool{}
		}
		db.ReadPrivate[uid] = *in.Enabled
		return reply{}, nil
	case "send":
		c := db.chat(uid, in.Chat)
		if c == nil {
			return nil, errors.New("会话不存在或没有权限")
		}
		id := "m_" + randomKey()
		if in.ID != "" {
			if !noncePattern.MatchString(in.ID) || in.Actor != uid {
				return nil, errors.New("发送账号或消息编号无效")
			}
			id = "m_" + tokenDigest("send/"+uid+"/"+c.ID+"/"+in.ID)
			for _, old := range c.Messages {
				if old.ID == id {
					if !old.Revoked && (old.Text != in.Text || old.File != in.File || old.Reply != in.Reply || in.Kind != "" && old.Kind != in.Kind) {
						return nil, errors.New("请求编号已使用")
					}
					return reply{"id": id}, nil
				}
			}
		}
		if in.Reply != "" && slices.IndexFunc(c.Messages, func(m message) bool { return m.ID == in.Reply && !m.Revoked }) < 0 {
			return nil, errors.New("原消息已撤回或不存在")
		}
		m := message{ID: id, From: uid, At: now, Text: in.Text, Reply: in.Reply, Kind: "text"}
		if in.Kind == "sealed" {
			if len(in.Audience) != len(c.Members) || !slices.Equal(in.Audience, c.Members) || in.Reply != "" || in.ID == "" {
				return nil, errors.New("成员已变化，请重新加密")
			}
			for _, id := range c.Members {
				if db.security(id).Public == "" {
					return nil, errors.New("成员尚未设置加密身份")
				}
			}
			if in.File != "" {
				f, ok := db.Files[in.File]
				if !ok || f.Owner != uid || f.Name != "message.pgp" || in.Text != "" {
					return nil, errors.New("请上传密文附件")
				}
				m.File = in.File
			} else if !strings.HasPrefix(in.Text, "-----BEGIN PGP MESSAGE-----") {
				return nil, errors.New("密文格式无效")
			}
			m.Kind = "sealed"
		} else if in.File == "" {
			if in.Kind != "" && in.Kind != "text" {
				return nil, errors.New("缺少附件")
			}
			if strings.TrimSpace(in.Text) == "" {
				return nil, errors.New("不能发送空消息")
			}
			if c.Leader != "" {
				m.Mentions = db.mentions(c, uid, m.Text)
			}
		} else {
			f, ok := db.readable(uid, in.File)
			if !ok {
				return nil, errors.New("文件不存在或没有权限")
			}
			if in.Kind == "" {
				in.Kind = f.Kind
			}
			if in.Kind != "file" && in.Kind != f.Kind && !(in.Kind == "voice" && f.Kind == "video") {
				return nil, errors.New("附件类型不匹配")
			}
			m.Kind, m.File, m.Name, m.Size = in.Kind, f.ID, f.Name, f.Size
		}
		c.Messages = append(c.Messages, m)
		return reply{"id": m.ID}, nil
	case "revoke":
		c := db.chat(uid, in.Chat)
		if c != nil {
			for i, m := range c.Messages {
				if m.ID == in.ID && m.From == uid && !m.Revoked {
					if m.Poll != nil {
						return nil, errors.New("请结束投票")
					}
					if m.Kind == "points" {
						return nil, errors.New("积分交易不能撤回")
					}
					c.Messages[i] = message{ID: m.ID, From: m.From, At: m.At, Kind: "text", Revoked: true}
					return reply{}, nil
				}
			}
		}
		return nil, errors.New("只能撤回自己发送的消息")
	case "post":
		if len(in.Files) > 9 || (len(in.Files) == 0 && strings.TrimSpace(in.Text) == "") {
			return nil, errors.New("请填写内容或选择至多 9 张图片")
		}
		for _, id := range in.Files {
			if f, ok := db.readable(uid, id); !ok || f.Kind != "image" {
				return nil, errors.New("图片不存在或没有权限")
			}
		}
		p := post{ID: "p_" + randomKey(), From: uid, At: now, Text: in.Text, Files: append([]string{}, in.Files...), Likes: []string{}, Comments: []comment{}}
		db.Posts = append(db.Posts, p)
		return reply{"id": p.ID}, nil
	case "like", "comment", "removePost":
		i := slices.IndexFunc(db.Posts, func(p post) bool { return p.ID == in.ID })
		if i < 0 {
			return nil, errors.New("动态已删除或不存在")
		}
		p := &db.Posts[i]
		switch action {
		case "like":
			if j := slices.Index(p.Likes, uid); j >= 0 {
				p.Likes = slices.Delete(p.Likes, j, j+1)
			} else {
				p.Likes = append(p.Likes, uid)
			}
		case "comment":
			if strings.TrimSpace(in.Text) == "" {
				return nil, errors.New("评论不能为空")
			}
			p.Comments = append(p.Comments, comment{From: uid, At: now, Text: in.Text})
		case "removePost":
			if p.From != uid {
				return nil, errors.New("只能删除自己发布的动态")
			}
			db.Posts = slices.Delete(db.Posts, i, i+1)
		}
	default:
		return nil, errors.New("不支持此操作")
	}
	return reply{}, nil
}
