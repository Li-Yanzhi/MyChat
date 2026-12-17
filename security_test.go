package main

import (
	"bytes"
	"encoding/json"
	"github.com/pquerna/otp/totp"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStepUp(t *testing.T) {
	a, _, guest := startTest(t, t.TempDir())
	login := reply{"handle": "factor_example", "password": randomKey()}
	payload, _ := json.Marshal(login)
	resp := guest.call("POST", "/api/register", "application/json", bytes.NewReader(payload))
	if resp.Code != 200 {
		t.Fatal(resp.Code)
	}
	first := testClient{guest.h, resp.Result().Cookies()[0].Value}
	auth := reply{"password": login["password"], "actor": first.state(t).Me}
	secret := first.post(t, "securitySetup", auth, 200)["secret"].(string)
	code, _ := totp.GenerateCode(secret, time.Now())
	auth["code"] = code
	result := first.post(t, "setOTP", auth, 200)
	codes := result["codes"].([]any)
	guest.post(t, "login", login, 401)
	login["code"] = code
	guest.post(t, "login", login, 401)
	login["code"] = codes[0]
	guest.post(t, "login", login, 200)
	guest.post(t, "login", login, 401)
	guest.post(t, "reset", reply{"handle": login["handle"], "password": randomKey(), "recovery": codes[1]}, 200)
	if first.call("GET", "/api/state", "", nil).Code != 401 {
		t.Fatal("old session active")
	}
	guest.post(t, "login", login, 401)
	a.mu.Lock()
	defer a.mu.Unlock()
	if bytes.Contains(a.saved, []byte(codes[1].(string))) {
		t.Fatal("recovery code leaked")
	}
}
func TestStageMigration(t *testing.T) {
	t.Setenv("MYCHAT_SNAPSHOT", "1")
	dir := t.TempDir()
	a, o, _ := startTest(t, dir)
	c := o.state(t).Chats[0]
	o.post(t, "send", reply{"chat": c.ID, "text": "first"}, 200)
	if a.disk.localPath == a.disk.mirror {
		t.Fatal("opened shared database")
	}
	dest := filepath.Join(t.TempDir(), "live")
	if err := maintain(dir, dest); err != nil {
		t.Fatal(err)
	}
	if err := stageMigration(dest); err != nil {
		t.Fatal(err)
	}
	_, again, _ := startTest(t, dest)
	again.post(t, "send", reply{"chat": c.ID, "text": "second"}, 200)
	if err := stageMigration(dest); err != nil {
		t.Fatal(err)
	}
	_, reopened, _ := startTest(t, dest)
	if len(reopened.state(t).Chats[0].Messages) != 2 {
		t.Fatal("lost write")
	}
	if _, err := os.Stat(filepath.Join(dest, "chat.json")); err != nil {
		t.Fatal(err)
	}
}
func TestWebPushControl(t *testing.T) {
	_, o, _ := startTest(t, t.TempDir())
	pub := o.post(t, "pushConfig", reply{}, 200)["public"]
	if pub == "" {
		t.Fatal("missing public key")
	}
	o.post(t, "subscribe", reply{"subscription": reply{"endpoint": "https://example.invalid/"}}, 400)
	o.post(t, "unsubscribe", reply{}, 200)
}
