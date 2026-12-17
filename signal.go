package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"time"
)

const (
	maxEvents      = 64
	signalTTL      = time.Minute
	maxQueuedBytes = 16 << 20
)

var callID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

type callInput struct {
	To   string          `json:"to"`
	Call string          `json:"call"`
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

type callEvent struct {
	From string          `json:"from"`
	Call string          `json:"call"`
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
	Seq  int64           `json:"seq"`
	at   time.Time
}

type pair struct {
	caller, callee string
	invited        time.Time
	accepted       bool
	sessions       [2]string
	room           *relayRoom
}

func (p pair) matches(from, to string) bool {
	return (from == p.caller && to == p.callee) || (from == p.callee && to == p.caller)
}

// All call state is transient and protected by app.mu. It is deliberately
// separate from both database snapshots and persisted preferences.
type callHub struct {
	available map[string]bool
	pairs     map[string]pair
	inbox     map[string][]callEvent
	bytes     int
}

func (a *app) advertise(uid string, capable bool) {
	if a.calls.available[uid] == capable {
		return
	}
	if a.calls.available == nil {
		a.calls.available = make(map[string]bool)
	}
	a.calls.available[uid] = capable
	a.bump()
}

func (a *app) expireCalls(now time.Time) {
	h := &a.calls
	for id := range h.available {
		if _, ok := a.lastSeen[id]; !ok {
			delete(h.available, id)
		}
	}
	for id, p := range h.pairs {
		_, online1 := a.lastSeen[p.caller]
		_, online2 := a.lastSeen[p.callee]
		if !online1 || !online2 || (!p.accepted && now.Sub(p.invited) >= signalTTL) {
			delete(h.pairs, id)
		}
	}
	for id, q := range h.inbox {
		n := 0
		for n < len(q) && now.Sub(q[n].at) >= signalTTL {
			h.bytes -= len(q[n].Data)
			n++
		}
		if n > 0 {
			h.inbox[id] = slices.Delete(q, 0, n)
		}
	}
}

func (a *app) signalsFor(uid string) []callEvent {
	q := a.calls.inbox[uid]
	now := time.Now()
	for len(q) > 0 && now.Sub(q[0].at) >= signalTTL {
		q = q[1:]
	}
	if q == nil {
		return []callEvent{}
	}
	return q
}

func (a *app) queueSignal(uid, session string, in callInput) (reply, error) {
	if in.To == uid || a.db.user(in.To) == nil || !callID.MatchString(in.Call) {
		return nil, errors.New("通话对象或编号无效")
	}
	if len(in.Data) == 0 {
		in.Data = json.RawMessage("{}")
	}
	if !validPrefs(in.Data) {
		return nil, errors.New("通话参数必须是 JSON 对象")
	}
	now := time.Now()
	a.expireCalls(now)
	h := &a.calls
	q := h.inbox[in.To]
	size := h.bytes + len(in.Data)
	if len(q) == maxEvents {
		size -= len(q[0].Data)
	}
	if size > maxQueuedBytes {
		return nil, errors.New("通话服务繁忙，请稍后再试")
	}
	p, exists := h.pairs[in.Call]
	if in.Type == "invite" {
		if exists {
			return nil, errors.New("通话编号已使用")
		}
		if !h.available[uid] || !h.available[in.To] {
			return nil, errors.New("当前设备或对方暂时无法接听通话")
		}
		active := 0
		for _, current := range h.pairs {
			if current.caller == uid {
				active++
			}
		}
		if active >= 4 {
			return nil, errors.New("请先结束已有通话")
		}
		if h.pairs == nil {
			h.pairs = make(map[string]pair)
		}
		h.pairs[in.Call] = pair{caller: uid, callee: in.To, invited: now, sessions: [2]string{session, ""}}
	} else {
		if !exists || !p.matches(uid, in.To) {
			return nil, errors.New("通话不存在或已结束")
		}
		side := 0
		if uid == p.callee {
			side = 1
		}
		if p.sessions[side] != "" && p.sessions[side] != session {
			return nil, errors.New("通话已在另一台设备上处理")
		}
		switch in.Type {
		case "accept":
			if uid != p.callee {
				return nil, errors.New("只有接听方可接受邀请")
			}
			if p.accepted {
				return nil, errors.New("通话已接听")
			}
			p.sessions[1] = session
			p.accepted = true
			h.pairs[in.Call] = p
		case "offer", "answer", "ice":
			// Trickle ICE may arrive before the remote SDP.
		case "relay":
			if !p.accepted || a.db.Cloud == nil {
				return nil, errors.New("通话未接听或不支持中继")
			}
			if p.room == nil {
				p.room = &relayRoom{}
				h.pairs[in.Call] = p
			}
		case "reject", "busy":
			if p.accepted {
				return nil, errors.New("通话已接听")
			}
			delete(h.pairs, in.Call)
		case "end":
			delete(h.pairs, in.Call)
		default:
			return nil, errors.New("不支持的通话操作")
		}
	}
	if h.inbox == nil {
		h.inbox = make(map[string][]callEvent)
	}
	if len(q) == maxEvents {
		q = slices.Delete(q, 0, 1)
	}
	a.bump()
	h.bytes = size
	h.inbox[in.To] = append(q, callEvent{
		From: uid, Call: in.Call, Type: in.Type, Data: in.Data, Seq: a.version, at: now,
	})
	return reply{"seq": a.version}, nil
}
