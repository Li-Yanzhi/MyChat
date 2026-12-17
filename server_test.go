package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testHost = "127.0.0.1:43210"

type testClient struct {
	h   http.Handler
	key string
}

type snapshot struct {
	Version int64          `json:"version"`
	Me      string         `json:"me"`
	Users   []profile      `json:"users"`
	Chats   []chat         `json:"chats"`
	Posts   []post         `json:"posts"`
	Prefs   map[string]any `json:"prefs"`
	LAN     any            `json:"lan"`
}

func startTest(t *testing.T, dir string) (*app, testClient, testClient) {
	t.Helper()
	a, err := openApp(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.close)
	if err := a.initCloud(); err != nil {
		t.Fatal(err)
	}
	srv := a.server(testHost)
	srv.Handler.(*endpoint).cloud = &cloudSite{dev: true}
	token := "test_session_0000000000000000000"
	a.mu.Lock()
	a.db.Sessions[tokenDigest(token)] = ownerID
	a.db.Cloud.Expires[tokenDigest(token)] = time.Now().Add(time.Hour).Unix()
	a.mu.Unlock()
	return a, testClient{srv.Handler, token}, testClient{srv.Handler, ""}
}

func (c testClient) call(method, path, ct string, r io.Reader) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://"+testHost+path, r)
	req.Header.Set("X-MyChat-Client", "1")
	if c.key != "" {
		req.AddCookie(&http.Cookie{Name: "mychat-test", Value: c.key})
	}
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	rec := httptest.NewRecorder()
	c.h.ServeHTTP(rec, req)
	return rec
}

func (c testClient) post(t *testing.T, action string, data reply, status int) reply {
	t.Helper()
	body, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	r := c.call("POST", "/api/"+action, "application/json", bytes.NewReader(body))
	if r.Code != status {
		t.Fatalf("%s: got %d want %d: %s", action, r.Code, status, r.Body.String())
	}
	var out reply
	if err = json.Unmarshal(r.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if status >= 400 && out["error"] == nil {
		t.Fatal("expected error")
	}
	return out
}

func (c testClient) state(t *testing.T) snapshot {
	t.Helper()
	r := c.call("GET", "/api/state", "", nil)
	if r.Code != 200 {
		t.Fatalf("state: %d %s", r.Code, r.Body.String())
	}
	var s snapshot
	if err := json.Unmarshal(r.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	if s.Me == "" || s.Version == 0 || s.Users == nil || s.Chats == nil || s.Posts == nil || s.Prefs == nil {
		t.Fatal("missing data in state")
	}
	return s
}

func (c testClient) join(t *testing.T, a *app, name string) testClient {
	t.Helper()
	a.mu.Lock()
	defer a.mu.Unlock()
	uid := "u_" + randomKey()
	c.key = randomKey()
	db := &a.db
	db.Sessions[tokenDigest(c.key)] = uid
	db.Cloud.Expires[tokenDigest(c.key)] = time.Now().Add(time.Hour).Unix()
	for _, user := range db.Users {
		db.Cloud.Contacts[uid] = append(db.Cloud.Contacts[uid], user.ID)
		db.Cloud.Contacts[user.ID] = append(db.Cloud.Contacts[user.ID], uid)
	}
	db.Users = append(db.Users, profile{ID: uid, Name: name, Avatar: "a3"})
	db.makeChat([]string{uid}, "")
	db.makeChat([]string{ownerID, uid}, "")
	if err := a.save(); err != nil {
		t.Fatal(err)
	}
	return c
}

func (c testClient) upload(t *testing.T, name string, data []byte) fileInfo {
	t.Helper()
	var buf bytes.Buffer
	mp := multipart.NewWriter(&buf)
	f, err := mp.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.Write(data); err != nil {
		t.Fatal(err)
	}
	if err = mp.Close(); err != nil {
		t.Fatal(err)
	}
	r := c.call("POST", "/api/upload", mp.FormDataContentType(), &buf)
	var x fileInfo
	if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &x) != nil || x.ID == "" || x.Size != int64(len(data)) {
		t.Fatalf("upload: %d %s", r.Code, r.Body.String())
	}
	return x
}

func TestAppAndSessions(t *testing.T) {
	a, o, guest := startTest(t, t.TempDir())
	for _, path := range []string{"/", "/icons.js"} {
		r := guest.call("GET", path, "", nil)
		if r.Code != 200 || r.Body.Len() == 0 {
			t.Fatalf("asset %s status %d", path, r.Code)
		}
	}
	s := o.state(t)
	if s.Me != "owner" || len(s.Chats) != 1 || s.Chats[0].Messages == nil || s.Users[0].Name != "我" || s.LAN != nil {
		t.Fatalf("initial state: %+v", s)
	}
	if guest.call("GET", "/api/state", "", nil).Code != 401 {
		t.Fatal("missing authentication")
	}
	for _, op := range []string{"join", "lan", "access"} {
		o.post(t, op, reply{}, 403)
	}
	g := guest.join(t, a, "访客")
	g.post(t, "lan", reply{"enabled": false}, 403)
	g.post(t, "profile", reply{"name": "小明", "bio": "个人签名", "avatar": "a4"}, 200)
	s = g.state(t)
	if s.LAN != nil || s.Me == "owner" || len(s.Chats) != 2 || s.Users[1].Name != "小明" {
		t.Fatal("unexpected guest state")
	}
	g.post(t, "logout", reply{}, 200)
	if g.call("GET", "/api/state", "", nil).Code != 401 {
		t.Fatal("logged out cookie accepted")
	}
	req := httptest.NewRequest("GET", "http://other.host/api/state", nil)
	rec := httptest.NewRecorder()
	o.h.ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatal("unverified host")
	}
}

func TestChatPrivacyAndRestart(t *testing.T) {
	dir := t.TempDir()
	a, o, guest := startTest(t, dir)
	g := guest.join(t, a, "甲")
	h := guest.join(t, a, "乙")
	gs, hs := g.state(t), h.state(t)
	dm := gs.Chats[1].ID
	g.post(t, "send", reply{"chat": dm, "text": "私密消息"}, 200)
	h.post(t, "send", reply{"chat": dm, "text": "不允许"}, 400)
	h.post(t, "edit", reply{"chat": dm, "add": []string{hs.Me}}, 400)
	id := g.post(t, "chat", reply{"members": []string{"owner", gs.Me, "owner"}}, 200)["id"]
	if id != dm {
		t.Fatal("duplicate DM")
	}
	group := g.post(t, "edit", reply{"chat": dm, "name": "一起喝茶", "add": []string{hs.Me}}, 200)["id"]
	original := o.post(t, "send", reply{"chat": group, "text": "晚上好"}, 200)["id"]
	response := h.post(t, "send", reply{"chat": group, "text": "你好", "reply": original}, 200)["id"]
	g.post(t, "revoke", reply{"chat": group, "id": response}, 400)
	h.post(t, "revoke", reply{"chat": group, "id": response}, 200)
	h.post(t, "send", reply{"chat": group, "text": "bad reply", "reply": response}, 400)
	hs = h.state(t)
	if len(hs.Chats) != 3 || hs.Chats[2].ID != group || len(hs.Chats[2].Messages) != 2 || !hs.Chats[2].Messages[1].Revoked {
		t.Fatal("group inherited private messages or did not retain revocation")
	}
	o.post(t, "prefs", reply{"demo": "private", "flag": true}, 200)
	g.post(t, "prefs", reply{"guest": "mine"}, 200)
	if g.state(t).Version != hs.Version {
		t.Fatal("prefs should not wake polling clients")
	}
	_, o2, guest2 := startTest(t, dir)
	g2 := testClient{guest2.h, g.key}
	if o2.state(t).Prefs["demo"] != "private" || g2.state(t).Prefs["demo"] != nil || g2.state(t).Prefs["guest"] != "mine" {
		t.Fatal("missing persistent sessions or prefs isolation")
	}
	if g2.state(t).Chats[1].Messages[0].Text != "私密消息" {
		t.Fatal("lost message on restart")
	}
	for _, name := range []string{databaseName, "prefs-owner.json"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("private data file permissions")
		}
	}
}

func TestFilesPostsAndRevocation(t *testing.T) {
	a, o, guest := startTest(t, t.TempDir())
	g := guest.join(t, a, "甲")
	h := guest.join(t, a, "乙")
	id := g.state(t).Chats[1].ID
	file := o.upload(t, "../../资料.html", []byte("<h1>html</h1>"))
	if file.Name != "资料.html" || file.Kind != "file" {
		t.Fatalf("file name or kind: %+v", file)
	}
	path := "/api/file/" + file.ID
	if g.call("GET", path, "", nil).Code != 404 {
		t.Fatal("unshared file readable")
	}
	mid := o.post(t, "send", reply{"chat": id, "file": file.ID}, 200)["id"]
	r := g.call("GET", path, "", nil)
	if r.Code != 200 || r.Header().Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(r.Header().Get("Content-Disposition"), "attachment") {
		t.Fatal("unsafe download")
	}
	if h.call("GET", path, "", nil).Code != 404 {
		t.Fatal("nonmember file readable")
	}
	h.post(t, "send", reply{"chat": h.state(t).Chats[1].ID, "file": file.ID}, 400)
	o.post(t, "revoke", reply{"chat": id, "id": mid}, 200)
	if g.call("GET", path, "", nil).Code != 404 {
		t.Fatal("revoked file readable")
	}
	pic := g.upload(t, "图.png", []byte("\x89PNG\r\n\x1a\n"))
	if pic.Kind != "image" {
		t.Fatal("expected image")
	}
	pid := g.post(t, "post", reply{"text": "图片", "files": []string{pic.ID}}, 200)["id"]
	if h.call("GET", "/api/file/"+pic.ID, "", nil).Code != 200 {
		t.Fatal("post file unavailable")
	}
	h.post(t, "like", reply{"id": pid}, 200)
	o.post(t, "comment", reply{"id": pid, "text": "赞"}, 200)
	p := g.state(t).Posts[0]
	if len(p.Likes) != 1 || len(p.Comments) != 1 || p.Comments[0].Text != "赞" {
		t.Fatal("missing likes or comments")
	}
	o.post(t, "removePost", reply{"id": pid}, 400)
	h.post(t, "like", reply{"id": pid}, 200)
	if len(h.state(t).Posts[0].Likes) != 0 {
		t.Fatal("like toggle")
	}
	g.post(t, "removePost", reply{"id": pid}, 200)
	if len(h.state(t).Posts) != 0 || h.call("GET", "/api/file/"+pic.ID, "", nil).Code != 404 {
		t.Fatal("deleted post still visible")
	}
}

func TestLongPollAndConcurrentMessages(t *testing.T) {
	a, o, guest := startTest(t, t.TempDir())
	g := guest.join(t, a, "甲")
	id := g.state(t).Chats[1].ID
	s := o.state(t)
	poll := make(chan *httptest.ResponseRecorder, 1)
	go func() { poll <- o.call("GET", fmt.Sprintf("/api/state?since=%d", s.Version), "", nil) }()
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			g.post(t, "send", reply{"text": "消息", "chat": id}, 200)
		}()
	}
	select {
	case r := <-poll:
		if r.Code != 200 || !strings.Contains(r.Body.String(), "消息") {
			t.Fatal("stale poll")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("long poll failed to wake")
	}
	wg.Wait()
	if len(o.state(t).Chats[1].Messages) != 10 {
		t.Fatal("lost concurrent message")
	}
}
