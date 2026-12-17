package main

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"
	"time"
)

func readWallet(t *testing.T, c testClient) pointWallet {
	t.Helper()
	r := c.call("GET", "/api/state", "", nil)
	var out struct{ Wallet pointWallet }
	if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &out) != nil || out.Wallet.Welcome != 1000 {
		t.Fatal("wallet unavailable")
	}
	return out.Wallet
}

func TestPoints(t *testing.T) {
	dir := t.TempDir()
	a, one, guest := startTest(t, dir)
	two, three := guest.join(t, a, "二"), guest.join(t, a, "三")
	b, c := two.state(t), three.state(t)
	dm := b.Chats[1].ID
	transfer := reply{"id": randomKey(), "actor": ownerID, "chat": dm, "kind": "transfer", "amount": 320, "count": 1}
	guest.post(t, "points", transfer, 401)
	two.post(t, "points", transfer, 400)
	id := one.post(t, "points", transfer, 200)["id"].(string)
	if one.post(t, "points", transfer, 200)["id"] != id {
		t.Fatal("retry duplicated")
	}
	transfer["amount"] = 5
	one.post(t, "points", transfer, 400)
	if readWallet(t, one).Balance != 680 || readWallet(t, two).Balance != 1000 || len(readWallet(t, three).Orders) != 0 {
		t.Fatal("reservation or privacy")
	}
	one.post(t, "revoke", reply{"chat": dm, "id": id}, 400)
	for _, amount := range []int{-2, 0, 681, 1000001} {
		one.post(t, "points", reply{"id": randomKey(), "actor": ownerID, "chat": dm, "kind": "transfer", "amount": amount, "count": 1}, 400)
	}
	accept := reply{"actor": b.Me, "id": id, "chat": dm, "kind": "collect"}
	three.post(t, "settle", reply{"actor": c.Me, "id": id, "chat": dm, "kind": "collect"}, 400)
	one.post(t, "settle", reply{"actor": ownerID, "id": id, "chat": dm, "kind": "collect"}, 400)
	for i := 0; i < 2; i++ {
		two.post(t, "settle", accept, 200)
	}
	if readWallet(t, two).Balance != 1320 {
		t.Fatal("double collect")
	}
	request := reply{"id": randomKey(), "actor": ownerID, "chat": dm, "kind": "request", "amount": 125, "count": 1}
	id = one.post(t, "points", request, 200)["id"].(string)
	accept["id"] = id
	two.post(t, "settle", accept, 400)
	if readWallet(t, two).Balance != 1320 {
		t.Fatal("payment before consent")
	}
	accept["kind"] = "pay"
	for i := 0; i < 2; i++ {
		two.post(t, "settle", accept, 200)
	}
	if readWallet(t, two).Balance != 1195 || readWallet(t, one).Balance != 805 {
		t.Fatal("wrong payer or duplicate debit")
	}
	transfer["id"] = randomKey()
	accept["id"] = one.post(t, "points", transfer, 200)["id"]
	accept["kind"] = "decline"
	two.post(t, "settle", accept, 200)
	if readWallet(t, one).Balance != 805 {
		t.Fatal("decline did not refund")
	}
	request["id"] = randomKey()
	id = one.post(t, "points", request, 200)["id"].(string)
	one.post(t, "settle", reply{"actor": ownerID, "id": id, "chat": dm, "kind": "cancel"}, 200)
	two.post(t, "settle", reply{"actor": b.Me, "id": id, "chat": dm, "kind": "pay"}, 400)
	_, reopened, other := startTest(t, dir)
	if readWallet(t, reopened).Balance != 805 || readWallet(t, testClient{other.h, two.key}).Balance != 1195 {
		t.Fatal("restart")
	}
}

func TestGroupPoints(t *testing.T) {
	a, s, guest := startTest(t, t.TempDir())
	b, c, d := guest.join(t, a, "二"), guest.join(t, a, "三"), guest.join(t, a, "四")
	u, v, w := b.state(t).Me, c.state(t).Me, d.state(t).Me
	group := s.post(t, "chat", reply{"members": []string{u, v}, "name": "group"}, 200)["id"].(string)
	pay := reply{"id": randomKey(), "actor": ownerID, "chat": group, "kind": "red", "amount": 101, "count": 2}
	s.post(t, "points", pay, 400)
	pay["count"] = 3
	s.post(t, "points", pay, 400)
	pay["count"] = 2
	pay["amount"] = 100
	id := s.post(t, "points", pay, 200)["id"].(string)
	if readWallet(t, b).Orders[id].Total != 0 {
		t.Fatal("unopened amount leaked")
	}
	s.post(t, "edit", reply{"chat": group, "add": []string{w}}, 200)
	claim := func(uid, id string) reply { return reply{"actor": uid, "chat": group, "id": id, "kind": "collect"} }
	d.post(t, "settle", claim(w, id), 400)
	b.post(t, "settle", claim(u, id), 200)
	if readWallet(t, b).Balance != 1050 {
		t.Fatal("equal share")
	}
	a.mu.Lock()
	a.db.Orders[id].Expires = time.Now().Add(-time.Minute).UnixMilli()
	a.mu.Unlock()
	c.post(t, "settle", claim(v, id), 400)
	if view := readWallet(t, s); view.Balance != 950 || view.Orders[id].Refund != 50 {
		t.Fatal("expiry refund")
	}
	pay["id"] = randomKey()
	pay["kind"] = "lucky"
	pay["amount"] = 89
	id = s.post(t, "points", pay, 200)["id"].(string)
	b.post(t, "settle", claim(u, id), 200)
	var wg sync.WaitGroup
	for _, entry := range []struct {
		client testClient
		uid    string
	}{{c, v}, {d, w}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body, _ := json.Marshal(claim(entry.uid, id))
			r := entry.client.call("POST", "/api/settle", "application/json", bytes.NewReader(body))
			if r.Code != 200 && r.Code != 400 {
				t.Errorf("status %d", r.Code)
			}
		}()
	}
	wg.Wait()
	o := readWallet(t, s).Orders[id]
	if o.Taken != 2 || o.Claims[0].Amount < 1 || o.Claims[1].Amount < 1 || o.Claims[0].Amount+o.Claims[1].Amount != 89 {
		t.Fatal("last share race")
	}
	if readWallet(t, s).Balance+readWallet(t, b).Balance+readWallet(t, c).Balance+readWallet(t, d).Balance != 4000 {
		t.Fatal("point conservation")
	}
}

func TestConcurrentSpend(t *testing.T) {
	a, s, g := startTest(t, t.TempDir())
	chat := g.join(t, a, "二").state(t).Chats[1].ID
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body, _ := json.Marshal(reply{"actor": ownerID, "id": randomKey(), "kind": "red", "chat": chat, "amount": 600, "count": 1})
			s.call("POST", "/api/points", "application/json", bytes.NewReader(body))
		}()
	}
	wg.Wait()
	if view := readWallet(t, s); len(view.Orders) != 1 || view.Balance != 400 {
		t.Fatal("concurrent overdraft")
	}
}

func TestPointsRollbackAndRetry(t *testing.T) {
	dir := t.TempDir()
	a, payer, guest := startTest(t, dir)
	receivable := guest.join(t, a, "收款人")
	state := receivable.state(t)
	chat := state.Chats[1].ID
	packet := reply{"actor": ownerID, "id": randomKey(), "kind": "red", "chat": chat, "amount": 1000, "count": 1}
	setMode := func(mode string) {
		if _, err := a.disk.Exec("PRAGMA query_only=" + mode); err != nil {
			t.Fatal(err)
		}
	}
	setMode("ON")
	payer.post(t, "points", packet, 500)
	setMode("OFF")
	if w := readWallet(t, payer); w.Balance != 1000 || len(w.Orders) != 0 {
		t.Fatal("creation persisted after write failure")
	}
	id := payer.post(t, "points", packet, 200)["id"].(string)
	claim := reply{"actor": state.Me, "id": id, "chat": chat, "kind": "collect"}
	setMode("ON")
	receivable.post(t, "settle", claim, 500)
	setMode("OFF")
	if w := readWallet(t, receivable); w.Balance != 1000 || w.Orders[id].Taken != 0 {
		t.Fatal("credit persisted after write failure")
	}
	receivable.post(t, "settle", claim, 200)
	if readWallet(t, payer).Balance != 0 || readWallet(t, receivable).Balance != 2000 {
		t.Fatal("successful retry")
	}
}
