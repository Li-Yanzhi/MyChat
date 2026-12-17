package main

import (
	"encoding/json"
	"github.com/gorilla/websocket"
	"net/http"
	"time"
)

type participant struct {
	ID       byte   `json:"id"`
	UID      string `json:"uid"`
	Key      string `json:"key"`
	session  string
	out      chan []byte
	controls chan any
	conn     *websocket.Conn
}

func (a *app) broadcastRoom(chat string) {
	room := a.rooms[chat]
	roster := make([]*participant, 0, len(room))
	for _, p := range room {
		roster = append(roster, p)
	}
	for _, p := range room {
		select {
		case p.controls <- roster:
		default:
			p.conn.Close()
		}
	}
	a.bump()
}
func (e *endpoint) canAttend(chat string, p *participant) bool {
	c := e.db.chat(p.UID, chat)
	return c != nil && c.Leader != "" && e.db.Sessions[p.session] == p.UID && e.db.Cloud.Expires[p.session] > time.Now().Unix() && e.allowed(p.UID)
}
func (e *endpoint) meeting(w http.ResponseWriter, r *http.Request, uid, session string) {
	chat := r.URL.Query().Get("chat")
	p := &participant{UID: uid, session: session, out: make(chan []byte, 32), controls: make(chan any, 10)}
	e.mu.Lock()
	ok := e.canAttend(chat, p)
	e.mu.Unlock()
	if r.Header.Get("Origin") == "" || !ok {
		fail(w, 403, "仅限群成员")
		return
	}
	up := websocket.Upgrader{HandshakeTimeout: 5 * time.Second}
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	p.conn = conn
	conn.SetReadLimit(64 << 10)
	conn.SetReadDeadline(time.Now().Add(8 * time.Second))
	var hello struct {
		Key string `json:"key"`
	}
	if conn.ReadJSON(&hello) != nil || len(hello.Key) > 512 || len(hello.Key) < 32 {
		return
	}
	p.Key = hello.Key
	e.mu.Lock()
	if e.rooms == nil {
		e.rooms = map[string]map[byte]*participant{}
	}
	room := e.rooms[chat]
	if room == nil {
		room = map[byte]*participant{}
		e.rooms[chat] = room
	}
	if len(room) >= 9 || !e.canAttend(chat, p) {
		e.mu.Unlock()
		return
	}
	for _, peer := range room {
		if peer.UID == uid {
			e.mu.Unlock()
			return
		}
	}
	for i := byte(1); i <= 9; i++ {
		if room[i] == nil {
			p.ID = i
			break
		}
	}
	room[p.ID] = p
	e.broadcastRoom(chat)
	e.mu.Unlock()
	done := make(chan struct{})
	defer func() {
		close(done)
		e.mu.Lock()
		defer e.mu.Unlock()
		delete(room, p.ID)
		e.broadcastRoom(chat)
		if len(room) == 0 {
			delete(e.rooms, chat)
		}
	}()
	go func() {
		defer conn.Close()
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			conn.SetWriteDeadline(time.Now().Add(7 * time.Second))
			select {
			case <-done:
				return
			case <-e.stopped:
				return
			case <-tick.C:
				e.mu.Lock()
				valid := e.canAttend(chat, p)
				e.mu.Unlock()
				if !valid || conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
					return
				}
			case roster := <-p.controls:
				if conn.WriteJSON(roster) != nil {
					return
				}
			case b := <-p.out:
				if conn.WriteMessage(websocket.BinaryMessage, b) != nil {
					return
				}
			}
		}
	}()
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(25 * time.Second)) })
	conn.SetReadDeadline(time.Now().Add(25 * time.Second))
	start := time.Now()
	count := 0
	for {
		kind, b, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if time.Since(start) > time.Second {
			count = 0
			start = time.Now()
		}
		count += len(b)
		if count > 5<<20 {
			return
		}
		e.mu.Lock()
		if !e.canAttend(chat, p) {
			e.mu.Unlock()
			return
		}
		if kind == websocket.BinaryMessage && len(b) > 29 {
			target := room[b[0]]
			if target != nil && target != p && e.canAttend(chat, target) {
				b[0] = p.ID
				select {
				case target.out <- b:
				default:
				}
			}
		} else if kind == websocket.TextMessage && e.db.chat(uid, chat).Leader == uid {
			var op struct {
				End    bool
				Remove byte
			}
			if json.Unmarshal(b, &op) == nil {
				for i, other := range room {
					if op.End || i == op.Remove {
						other.conn.Close()
					}
				}
			}
		}
		e.mu.Unlock()
	}
}
