package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestLegacyMigration(t *testing.T) {
	dir := t.TempDir()
	id := "f_" + randomKey()
	c := newChat([]string{ownerID}, "")
	c.Messages = []message{{ID: "old", From: ownerID, Kind: "file", File: id, Text: "旧消息"}}
	data := database{Cloud: &accounts{Expires: map[string]int64{}}, Format: 1, Users: []profile{{ID: ownerID}}, Sessions: map[string]string{}, Chats: []chat{c}, Files: map[string]upload{id: {fileInfo: fileInfo{ID: id, Kind: "file", Name: "demo", Size: 5}, Owner: ownerID}}}
	original, _ := json.Marshal(data)
	path := filepath.Join(dir, "chat.json")
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "files"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "files", id), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	a, o, _ := startTest(t, dir)
	if got := o.call("GET", "/api/file/"+id, "", nil); got.Code != 200 || got.Body.String() != "hello" {
		t.Fatal("attachment migration")
	}
	o.post(t, "send", reply{"chat": c.ID, "text": "新消息"}, 200)
	var count int
	if err := a.disk.QueryRow("SELECT COUNT(*) FROM messages").Scan(&count); err != nil || count != 2 {
		t.Fatal(err, count)
	}
	var meta []byte
	if err := a.disk.QueryRow("SELECT document FROM app_state").Scan(&meta); err != nil || bytes.Contains(meta, []byte("新消息")) || bytes.Contains(meta, []byte(id)) {
		t.Fatal("metadata contains messages or files")
	}
	_, again, _ := startTest(t, dir)
	msgs := again.state(t).Chats[0].Messages
	if len(msgs) != 2 || msgs[0].File != id || msgs[1].Text != "新消息" {
		t.Fatal("migration replayed")
	}
	after, _ := os.ReadFile(path)
	if !bytes.Equal(after, original) {
		t.Fatal("original changed")
	}
}
func TestMigrationFailure(t *testing.T) {
	dir := t.TempDir()
	data := database{Format: 1, Users: []profile{{ID: ownerID}}, Sessions: map[string]string{}, Files: map[string]upload{}, Chats: []chat{newChat([]string{ownerID}, "")}}
	data.Chats[0].Messages = []message{{ID: "first"}, {ID: "bad", File: "missing"}}
	seed := func() {
		raw, _ := json.Marshal(data)
		if err := os.WriteFile(filepath.Join(dir, "chat.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	seed()
	if a, err := openApp(dir); err == nil {
		a.close()
		t.Fatal("accepted broken reference")
	}
	data.Chats[0].Messages = data.Chats[0].Messages[:1]
	seed()
	a, err := openApp(dir)
	if err != nil {
		t.Fatal(err)
	}
	a.close()
	if err := os.Rename(filepath.Join(dir, databaseName), filepath.Join(dir, "moved")); err != nil {
		t.Fatal(err)
	}
	if a, err = openApp(dir); err == nil {
		a.close()
		t.Fatal("silently reimported stale backup")
	}
}
func TestRetryDeltaAndRead(t *testing.T) {
	a, o, g := startTest(t, t.TempDir())
	b := g.join(t, a, "收件人")
	state := b.state(t)
	chatID := state.Chats[1].ID
	once := reply{"chat": chatID, "id": randomKey(), "actor": ownerID, "text": "第一条"}
	first := o.post(t, "send", once, 200)["id"]
	if first != o.post(t, "send", once, 200)["id"] {
		t.Fatal("duplicate")
	}
	once["text"] = "不同消息"
	o.post(t, "send", once, 400)
	before := b.state(t)
	o.post(t, "send", reply{"chat": chatID, "text": "第二条"}, 200)
	endpoint := fmt.Sprintf("/api/state?since=%d&epoch=%s", before.Version, a.epoch)
	var delta snapshot
	if err := json.Unmarshal(b.call("GET", endpoint, "", nil).Body.Bytes(), &delta); err != nil {
		t.Fatal(err)
	}
	got := delta.Chats[1]
	if len(got.Messages) != 1 || got.Messages[0].Text != "第二条" || *got.DeltaCount != 2 {
		t.Fatal("incorrect delta")
	}
	ack := func(n int, status int) {
		b.post(t, "ack", reply{"actor": state.Me, "acks": []reply{{"chat": chatID, "delivered": n, "read": n}}}, status)
	}
	ack(2, 200)
	ack(1, 200)
	ack(3, 400)
	if o.state(t).Chats[1].Receipts[state.Me].Read != 2 {
		t.Fatal("receipt regressed")
	}
	b.post(t, "readPrivacy", reply{"enabled": true}, 200)
	if o.state(t).Chats[1].Receipts[state.Me].Read != 0 || b.state(t).Chats[1].Receipts[state.Me].Read != 2 {
		t.Fatal("privacy")
	}
	o.post(t, "revoke", reply{"chat": chatID, "id": first}, 200)
	once["text"] = "第一条"
	o.post(t, "send", once, 200)
	if len(b.state(t).Chats[1].Messages) != 2 {
		t.Fatal("revoked message replayed")
	}
}

func TestMaintenance(t *testing.T) {
	dir := t.TempDir()
	a, o, _ := startTest(t, dir)
	f := o.upload(t, "file.txt", []byte("demo"))
	chatID := o.state(t).Chats[0].ID
	o.post(t, "send", reply{"chat": chatID, "file": f.ID}, 200)
	o.post(t, "prefs", reply{"theme": "dark"}, 200)
	dest := filepath.Join(t.TempDir(), "export")
	if err := maintain(dir, dest); err != nil {
		t.Fatal(err)
	}
	if err := maintain(dir, dest); err == nil {
		t.Fatal("overwrite")
	}
	b, err := os.ReadFile(filepath.Join(dest, "chat.json"))
	var legacy database
	if err != nil || json.Unmarshal(b, &legacy) != nil || legacy.Chats[0].Messages[0].File != f.ID {
		t.Fatal("invalid export")
	}
	if err = maintain(dest, ""); err != nil {
		t.Fatal(err)
	}
	_, again, _ := startTest(t, dest)
	if again.state(t).Prefs["theme"] != "dark" || again.call("GET", "/api/file/"+f.ID, "", nil).Body.String() != "demo" {
		t.Fatal("incomplete restore")
	}
	if err = os.Truncate(filepath.Join(a.dir, "files", f.ID), 1); err != nil {
		t.Fatal(err)
	}
	if err = maintain(dir, ""); err == nil {
		t.Fatal("missed damaged attachment")
	}
}
