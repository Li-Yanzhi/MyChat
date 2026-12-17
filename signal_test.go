package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type callSnapshot struct {
	snapshot
	Signals []callEvent `json:"signals"`
}

func (c testClient) capable(t *testing.T) callSnapshot {
	t.Helper()
	r := c.call("GET", "/api/state?callable=1", "", nil)
	var s callSnapshot
	if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &s) != nil || s.Signals == nil {
		t.Fatalf("missing signaling snapshot (%d)", r.Code)
	}
	return s
}

func TestCallIsolation(t *testing.T) {
	dir := t.TempDir()
	a, o, guest := startTest(t, dir)
	g, h := guest.join(t, a, "甲"), guest.join(t, a, "乙")
	o.capable(t)
	uid := g.state(t).Me
	invite := reply{"to": uid, "from": "forged", "call": "call1", "type": "invite", "data": reply{"video": true}}
	o.post(t, "signal", invite, 400)
	g.capable(t)
	h.capable(t)
	if !o.state(t).Users[1].Callable {
		t.Fatal("capability not advertised")
	}
	before := o.state(t).Version
	path := filepath.Join(dir, databaseName)
	old, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	result := o.post(t, "signal", invite, 200)
	seq := int64(result["seq"].(float64))
	if seq <= before {
		t.Fatal("no invalidation on invite")
	}
	for i := 0; i < 2; i++ {
		s := g.capable(t)
		if len(s.Signals) != 1 {
			t.Fatal("signal missing or consumed")
		}
		event := s.Signals[0]
		if event.Seq != seq || event.From != ownerID || event.Call != "call1" || string(event.Data) != `{"video":true}` {
			t.Fatalf("incorrect event: %+v", event)
		}
	}
	if len(h.capable(t).Signals) != 0 || len(o.capable(t).Signals) != 0 {
		t.Fatal("cross-client signal leak")
	}
	h.post(t, "signal", reply{"call": "call1", "to": uid, "type": "ice"}, 400)
	g.post(t, "signal", reply{"call": "call1", "to": ownerID, "type": "not-a-signal"}, 400)
	g.post(t, "signal", reply{"call": "call1", "to": ownerID, "type": "accept"}, 200)
	o.post(t, "signal", reply{"call": "call1", "to": uid, "type": "ice", "data": reply{"candidate": "test"}}, 200)
	o.post(t, "signal", reply{"call": "call1", "to": uid, "type": "offer", "data": reply{"sdp": "test SDP"}}, 200)
	g.post(t, "signal", reply{"call": "call1", "to": ownerID, "type": "answer", "data": reply{"sdp": "test answer"}}, 200)
	a.mu.Lock()
	p := a.calls.pairs["call1"]
	p.invited = time.Now().Add(-2 * time.Minute)
	a.calls.pairs["call1"] = p
	a.mu.Unlock()
	o.post(t, "signal", reply{"call": "call1", "to": uid, "type": "end"}, 200)
	g.post(t, "signal", reply{"call": "call1", "to": ownerID, "type": "ice"}, 400)
	events := g.capable(t).Signals
	if len(events) != 4 || events[3].Type != "end" || events[3].Seq <= events[2].Seq {
		t.Fatal("call lifetime or ordering")
	}
	current, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(old, current) {
		t.Fatal("signal persisted")
	}
	_, owner2, _ := startTest(t, dir)
	reloaded := owner2.state(t)
	if reloaded.Users[0].Callable || reloaded.Users[1].Callable || len(owner2.capable(t).Signals) > 0 {
		t.Fatal("transient signaling survived restart")
	}
}

func TestCallLimitsAndExpiry(t *testing.T) {
	a, o, guest := startTest(t, t.TempDir())
	g := guest.join(t, a, "甲")
	o.capable(t)
	uid := g.capable(t).Me
	guest.post(t, "signal", reply{"to": ownerID, "type": "invite", "call": "first"}, 401)
	o.post(t, "signal", reply{"to": ownerID, "type": "invite", "call": "first"}, 400)
	o.post(t, "signal", reply{"to": uid, "type": "invite", "call": "first", "data": []string{"bad"}}, 400)
	o.post(t, "signal", reply{"to": uid, "type": "invite", "call": "first", "data": reply{"padding": strings.Repeat("a", 100<<10)}}, 413)
	o.post(t, "signal", reply{"to": uid, "type": "invite", "call": "first"}, 200)
	for i := 0; i < 70; i++ {
		o.post(t, "signal", reply{"to": uid, "type": "ice", "call": "first", "data": reply{"candidate": fmt.Sprint(i)}}, 200)
	}
	q := g.capable(t).Signals
	if len(q) != 64 || string(q[0].Data) != `{"candidate":"6"}` {
		t.Fatal("recipient bounds")
	}
	a.mu.Lock()
	a.expireCalls(time.Now().Add(2 * time.Minute))
	total := a.calls.bytes
	a.mu.Unlock()
	if total != 0 || len(g.capable(t).Signals) > 0 {
		t.Fatal("stale signal retained")
	}
	g.post(t, "signal", reply{"to": ownerID, "type": "accept", "call": "first"}, 400)
	o.post(t, "signal", reply{"to": uid, "type": "invite", "call": "second"}, 200)
	a.mu.Lock()
	delete(a.lastSeen, uid)
	a.expireCalls(time.Now())
	defer a.mu.Unlock()
	if len(a.calls.pairs) != 0 {
		t.Fatal("call retained after disconnect")
	}
}
