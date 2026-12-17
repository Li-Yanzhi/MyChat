package main

import (
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

// Each accepted call has at most two live sockets. All membership changes
// happen under app.mu. Slow peers drop frames instead of queuing old media.
type relayRoom struct {
	peers [2]chan []byte
}

func (e *endpoint) mediaRelay(w http.ResponseWriter, r *http.Request, uid, session string) {
	id := r.URL.Query().Get("call")
	// cloudRoute already checked the exact origin if present. Require it here.
	if r.Header.Get("Origin") == "" || !websocket.IsWebSocketUpgrade(r) {
		fail(w, 403, "仅支持站内通话")
		return
	}
	e.mu.Lock()
	p := e.calls.pairs[id]
	side := 0
	if uid == p.callee {
		side = 1
	}
	room := p.room
	if !p.accepted || room == nil || p.sessions[side] != session || room.peers[side] != nil ||
		!e.db.Cloud.friends(p.caller, p.callee) {
		e.mu.Unlock()
		fail(w, 403, "通话不可用")
		return
	}
	out := make(chan []byte, 10)
	room.peers[side] = out
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		room.peers[side] = nil
		e.mu.Unlock()
	}()
	upgrader := websocket.Upgrader{HandshakeTimeout: 5 * time.Second}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(96 << 10)
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer conn.Close()
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-e.stopped:
				return
			case <-tick.C:
				e.mu.Lock()
				valid := e.calls.pairs[id].room == room && e.allowed(uid) &&
					e.db.Sessions[session] == uid && e.db.Cloud.Expires[session] > time.Now().Unix()
				e.mu.Unlock()
				if !valid {
					return
				}
			case packet := <-out:
				conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
				if conn.WriteMessage(websocket.BinaryMessage, packet) != nil {
					return
				}
			}
		}
	}()
	start := time.Now()
	bytes, frames := 0, 0
	for {
		conn.SetReadDeadline(time.Now().Add(18 * time.Second))
		typ, packet, err := conn.ReadMessage()
		if err != nil || typ != websocket.BinaryMessage || len(packet) < 29 {
			return
		}
		if time.Since(start) >= time.Second {
			start = time.Now()
			bytes, frames = 0, 0
		}
		bytes += len(packet)
		frames++
		if bytes > 768<<10 || frames > 180 {
			return
		}
		e.mu.Lock()
		if e.calls.pairs[id].room != room {
			e.mu.Unlock()
			return
		}
		target := room.peers[1-side]
		e.mu.Unlock()
		select {
		case target <- packet:
		default:
		}
	}
}
