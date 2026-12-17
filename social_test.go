package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestGroupAccess(t *testing.T) {
	a, owner, g := startTest(t, t.TempDir())
	b, c, d := g.join(t, a, "乙"), g.join(t, a, "丙"), g.join(t, a, "丁")
	bid, cid := b.state(t).Me, c.state(t).Me
	group := owner.post(t, "chat", reply{"members": []string{bid, cid}}, 200)["id"].(string)
	b.post(t, "edit", reply{"chat": group, "name": "越权"}, 400)
	b.post(t, "group", reply{"chat": group, "kind": "notice", "text": "越权"}, 400)
	b.post(t, "groupCode", reply{"chat": group}, 400)
	owner.post(t, "group", reply{"chat": group, "kind": "leave"}, 400)
	key := owner.post(t, "groupCode", reply{"chat": group}, 200)["key"].(string)
	if strings.Contains(b.call("GET", "/api/state", "", nil).Body.String(), key) {
		t.Fatal("invitation leaked")
	}
	newKey := owner.post(t, "groupCode", reply{"chat": group, "kind": "reset"}, 200)["key"].(string)
	d.post(t, "joinCode", reply{"id": key}, 400)
	d.post(t, "joinCode", reply{"id": newKey}, 200)
	d.post(t, "joinCode", reply{"id": newKey}, 200)
	d.post(t, "group", reply{"chat": group, "kind": "leave"}, 200)
	d.post(t, "joinCode", reply{"id": newKey}, 400)
	owner.post(t, "group", reply{"chat": group, "kind": "remove", "id": cid}, 200)
	c.post(t, "send", reply{"chat": group, "text": "越权"}, 400)
	if dm := owner.post(t, "chat", reply{"members": []string{bid}}, 200)["id"]; dm == group {
		t.Fatal("group became a DM")
	}
	owner.post(t, "group", reply{"chat": group, "kind": "transfer", "id": bid}, 200)
	owner.post(t, "group", reply{"chat": group, "kind": "dissolve"}, 400)
	key = b.post(t, "groupCode", reply{"chat": group}, 200)["key"].(string)
	a.mu.Lock()
	a.db.GroupLinks[group] = groupInvite{key, time.Now().UnixMilli() - 10}
	a.mu.Unlock()
	d.post(t, "joinCode", reply{"id": key}, 400)
	b.post(t, "group", reply{"chat": group, "kind": "dissolve"}, 200)
	b.post(t, "send", reply{"chat": group, "text": "越权"}, 400)
}
func TestPollReactionBatch(t *testing.T) {
	a, owner, g := startTest(t, t.TempDir())
	b, c, d := g.join(t, a, "乙"), g.join(t, a, "丙"), g.join(t, a, "丁")
	bid, cid := b.state(t).Me, c.state(t).Me
	group := owner.post(t, "chat", reply{"members": []string{bid, cid}}, 200)["id"].(string)
	dm := owner.post(t, "chat", reply{"members": []string{bid}}, 200)["id"].(string)
	b.post(t, "poll", reply{"chat": group, "text": "主题", "options": []string{"一", "一 "}}, 400)
	poll := b.post(t, "poll", reply{"chat": group, "text": "主题", "options": []string{"一", "二"}}, 200)["id"].(string)
	choice := reply{"chat": group, "id": poll, "amount": 1}
	d.post(t, "vote", choice, 400)
	c.post(t, "vote", choice, 200)
	c.post(t, "vote", choice, 400)
	c.post(t, "closePoll", choice, 400)
	owner.post(t, "closePoll", choice, 200)
	b.post(t, "vote", choice, 400)
	b.post(t, "revoke", choice, 400)
	mid := owner.post(t, "send", reply{"chat": group, "text": "abc"}, 200)["id"].(string)
	reaction := reply{"chat": group, "id": mid, "text": "👍"}
	d.post(t, "react", reaction, 400)
	c.post(t, "react", reaction, 200)
	c.post(t, "react", reaction, 200)
	batch := reply{"chat": group, "id": dm, "ids": []string{mid, poll}}
	owner.post(t, "forwardBatch", batch, 400)
	batch["ids"] = []string{mid, mid}
	owner.post(t, "forwardBatch", batch, 400)
	batch["ids"] = []string{mid}
	c.post(t, "forwardBatch", batch, 400)
	owner.post(t, "forwardBatch", batch, 200)
	for _, ch := range b.state(t).Chats {
		if ch.ID == dm && (len(ch.Messages) != 1 || ch.Messages[0].Text != "abc" || ch.Messages[0].ID == mid) {
			t.Fatal("invalid forwarded history")
		}
		if ch.ID == group && len(ch.findMessage(mid).Reactions) != 0 {
			t.Fatal("toggle failed")
		}
	}
}
func TestDeviceIsolation(t *testing.T) {
	a, owner, g := startTest(t, t.TempDir())
	b := g.join(t, a, "乙")
	row := owner.post(t, "devices", reply{}, 200)["items"].([]any)[0].(map[string]any)
	owner.post(t, "signoutDevice", reply{"id": row["id"]}, 400)
	b.post(t, "signoutDevice", reply{"id": row["id"]}, 400)
	owner.state(t)
}
func TestPublicHost(t *testing.T) {
	a, _, _ := startTest(t, t.TempDir())
	const publicHost = "chat.example.com"
	e := a.server(publicHost).Handler.(*endpoint)
	e.cloud = &cloudSite{}
	for _, tc := range []struct {
		host, path, ua string
		status         int
		has            string
	}{
		{publicHost, "/", "", 200, "social.js"},
		{"wrong.invalid", "/", "", 403, ""},
	} {
		req := httptest.NewRequest(http.MethodGet, "https://"+tc.host+tc.path, nil)
		req.Header.Set("User-Agent", tc.ua)
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.has) {
			t.Fatal(tc, w.Code)
		}
	}
}
