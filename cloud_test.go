package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestCloudAccounts(t *testing.T) {
	dir := t.TempDir()
	a, err := openApp(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.close()
	if err = a.initCloud(); err != nil {
		t.Fatal(err)
	}
	srv := a.server(testHost)
	srv.Handler.(*endpoint).cloud = &cloudSite{}
	run := func(cookie *http.Cookie, action string, body reply, status int) *httptest.ResponseRecorder {
		buf, _ := json.Marshal(body)
		method := "POST"
		if body == nil {
			method = "GET"
		}
		req := httptest.NewRequest(method, "https://"+testHost+"/api/"+action, bytes.NewReader(buf))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-MyChat-Client", "1")
		req.Header.Set("Origin", "https://"+testHost)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		res := httptest.NewRecorder()
		srv.Handler.ServeHTTP(res, req)
		if res.Code != status {
			t.Fatalf("%s expected %d got %d", action, status, res.Code)
		}
		return res
	}
	user := func(name string) *http.Cookie {
		res := run(nil, "register", reply{"handle": name, "password": "local-password-test"}, 200)
		c := res.Result().Cookies()[0]
		if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.MaxAge <= 0 {
			t.Fatal("cookie attributes")
		}
		return c
	}
	get := func(c *http.Cookie) snapshot {
		var s snapshot
		if err := json.Unmarshal(run(c, "state", nil, 200).Body.Bytes(), &s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	c1 := user("cloud_a")
	c2 := user("cloud_b")
	c3 := user("cloud_c")
	run(nil, "state", nil, 401)
	run(nil, "register", reply{"handle": "CLOUD_A", "password": "local-password-test"}, 409)
	run(nil, "login", reply{"handle": "cloud_b", "password": "bad-password"}, 401)
	uid := get(c1).Me
	if len(get(c2).Users) != 1 {
		t.Fatal("unrelated user visible")
	}
	run(c2, "chat", reply{"members": []string{uid}}, 403)
	run(c1, "post", reply{"text": "hello"}, 200)
	run(c2, "friend", reply{"id": "cloud_a"}, 200)
	run(c1, "answerFriend", reply{"id": get(c2).Me, "enabled": true}, 200)
	if len(get(c2).Posts) != 1 || len(get(c3).Posts) != 0 || len(get(c3).Users) != 1 {
		t.Fatal("post permissions")
	}
	run(c3, "like", reply{"id": get(c1).Posts[0].ID}, 403)
	run(c3, "lan", reply{"enabled": true}, 403)
	run(c3, "join", reply{"name": "x"}, 403)
	peer := get(c2).Me
	run(c1, "state?callable=1", nil, 200)
	run(c2, "state?callable=1", nil, 200)
	send := func(c *http.Cookie, to, kind string, status int) {
		run(c, "signal", reply{"to": to, "call": "rtc", "type": kind}, status)
	}
	send(c1, peer, "invite", 200)
	send(c1, peer, "relay", 400)
	send(c2, uid, "accept", 200)
	send(c2, uid, "accept", 400)
	send(c2, uid, "reject", 400)
	send(c3, uid, "relay", 403)
	second := run(nil, "login", reply{"handle": "cloud_b", "password": "local-password-test"}, 200).Result().Cookies()[0]
	send(second, uid, "end", 400)
	send(second, uid, "relay", 400)
	send(c2, uid, "relay", 200)
	send(c1, peer, "relay", 200)
	run(nil, "relay?call=rtc", nil, 401)
	run(c1, "relay?call=rtc", nil, 403)
	if os.Getenv("MYCHAT_LIVE") == "1" {
		checkRelay(t, a, c1, c2, c3, second)
	}
	send(c1, peer, "end", 200)
	send(c2, uid, "relay", 400)
	run(c1, "logout", reply{}, 200)
	run(c1, "state", nil, 401)
	a.mu.Lock()
	a.db.Cloud.Expires[tokenDigest(c2.Value)] = time.Now().Unix() - 1
	a.mu.Unlock()
	run(c2, "state", nil, 401)
	data, err := os.ReadFile(filepath.Join(dir, databaseName))
	if err != nil || bytes.Contains(data, []byte("local-password-test")) || bytes.Contains(data, []byte(c3.Value)) {
		t.Fatal("credential storage")
	}
}

func checkRelay(t *testing.T, a *app, caller, callee, third, otherLogin *http.Cookie) {
	t.Helper()
	e := &endpoint{app: a, cloud: &cloudSite{dev: true}}
	s := httptest.NewUnstartedServer(e)
	e.host = s.Listener.Addr().String()
	s.Start()
	defer s.Close()
	dial := func(c *http.Cookie, origin string, status int) *websocket.Conn {
		t.Helper()
		headers := http.Header{"Origin": {origin}, "Cookie": {e.cloud.cookieName() + "=" + c.Value}}
		conn, res, err := websocket.DefaultDialer.Dial("ws://"+e.host+"/api/relay?call=rtc", headers)
		if res == nil || res.StatusCode != status || (err == nil) != (status == 101) {
			t.Fatalf("relay upgrade: expected %d, got %v (%v)", status, res, err)
		}
		if conn != nil {
			t.Cleanup(func() { conn.Close() })
		}
		return conn
	}
	dial(caller, "", 403)
	dial(caller, "https://other.invalid", 403)
	dial(third, s.URL, 403)
	dial(otherLogin, s.URL, 403)
	left := dial(caller, s.URL, 101)
	dial(caller, s.URL, 403)
	right := dial(callee, s.URL, 101)
	data := bytes.Repeat([]byte{45}, 123)
	if err := left.WriteMessage(websocket.BinaryMessage, data); err != nil {
		t.Fatal(err)
	}
	right.SetReadDeadline(time.Now().Add(2 * time.Second))
	kind, packet, err := right.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(packet, data) {
		t.Fatal("relay packet mismatch", err)
	}
	left.Close()
	right.Close()
}
