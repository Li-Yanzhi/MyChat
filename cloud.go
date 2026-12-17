package main

import (
	"bytes"
	"context"
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const serverVersion = "1.6.0"
const desktopVersion = "1.6.0"

type loginRecord struct{ UID, Salt, Hash string }
type accounts struct {
	Logins   map[string]loginRecord
	Expires  map[string]int64
	Pending  map[string][]string
	Contacts map[string][]string
}
type cloudSite struct {
	dir string
	dev bool
}
type bucket struct {
	start time.Time
	n     int
}
type cloudGuard struct {
	sync.Mutex
	buckets map[string]bucket
	uploads int
	hashing bool
}

func (g *cloudGuard) limit(key string, n int, d time.Duration) bool {
	g.Lock()
	defer g.Unlock()
	if g.buckets == nil {
		g.buckets = map[string]bucket{}
	}
	if len(g.buckets) > 5000 {
		for k, v := range g.buckets {
			if time.Since(v.start) > time.Hour {
				delete(g.buckets, k)
			}
		}
		if len(g.buckets) > 5000 {
			return false
		}
	}
	b := g.buckets[key]
	if time.Since(b.start) > d {
		b = bucket{start: time.Now()}
	}
	b.n++
	g.buckets[key] = b
	return b.n <= n
}
func (g *cloudGuard) reserveUpload() bool {
	g.Lock()
	defer g.Unlock()
	if g.uploads >= 4 {
		return false
	}
	g.uploads++
	return true
}
func (g *cloudGuard) endUpload() { g.Lock(); g.uploads--; g.Unlock() }
func (s *cloudSite) cookieName() string {
	if s.dev {
		return "mychat-test"
	}
	return "__Host-mychat"
}
func (a *app) initCloud() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.db.Cloud != nil {
		return nil
	}
	if len(a.db.Users) != 1 || len(a.db.Chats) != 1 || len(a.db.Chats[0].Messages) > 0 || len(a.db.Files) > 0 || len(a.db.Posts) > 0 {
		return errors.New("云端必须使用独立数据目录")
	}
	a.db.Cloud = &accounts{map[string]loginRecord{}, map[string]int64{}, map[string][]string{}, map[string][]string{}}
	return a.save()
}
func serveCloud(dir string) error {
	host := os.Getenv("MYCHAT_HOST")
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	addr := "127.0.0.1:" + port
	dev := host == ""
	if dev {

		host = addr
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, "server.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("数据目录被占用 %w", err)
	}
	if err := stageMigration(dir); err != nil {
		return err
	}
	a, err := openApp(dir)
	if err != nil {
		return err
	}
	defer a.close()
	if err = a.initCloud(); err != nil {
		return err
	}
	srv := a.server(host)
	srv.Addr = addr
	srv.Handler.(*endpoint).cloud = &cloudSite{os.Getenv("MYCHAT_DOWNLOADS"), dev}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() { <-ctx.Done(); _ = srv.Close() }()
	fmt.Println("MyChat ready", host, addr)
	if err = srv.ListenAndServe(); err != http.ErrServerClosed {
		return err
	}
	return nil
}

var downloadFiles = map[string]bool{"MyChat-macOS-arm64.dmg": true, "MyChat-macOS-arm64.zip": true, "MyChat-Windows-x64.zip": true, "MyChat-Setup-x64.exe": true, "SHA256SUMS": true, "MyChat-macOS-arm64.zip.sig": true, "MyChat-Setup-x64.exe.sig": true}

func (e *endpoint) cloudRoute(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path
	if path == "/healthz" {
		respond(w, 200, reply{"status": "ok", "version": serverVersion})
		return false
	}
	scheme := "https"
	if e.cloud.dev {
		scheme = "http"
	} else {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000")
	}
	if !strings.EqualFold(r.Host, e.host) || r.Header.Get("Origin") != "" && r.Header.Get("Origin") != scheme+"://"+e.host {
		fail(w, 403, "请从 MyChat 正式地址访问")
		return false
	}
	if r.Method != "GET" && r.Method != "HEAD" && (r.Method != "POST" || r.Header.Get("X-MyChat-Client") != "1") {
		fail(w, 403, "请求来源无效")
		return false
	}
	if path == "/api/version" && r.Method == http.MethodGet {
		respond(w, 200, reply{"server": serverVersion, "macOS": desktopVersion, "windows": desktopVersion})
		return false
	}
	if path == "/" || path == "/index.html" {
		b, _ := client.ReadFile("web/index.html")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if e.cloud.dir == "" {
			b = bytes.Replace(b, []byte("<body>"), []byte(`<body data-web-only="true">`), 1)
		}
		w.Write(bytes.Replace(b, []byte("<head>"), []byte(`<head><meta name="mychat-version" content="`+serverVersion+`">`), 1))
		return false
	}
	if strings.HasPrefix(path, "/downloads/") {
		file := strings.TrimPrefix(path, "/downloads/")
		if !downloadFiles[file] || e.cloud.dir == "" {
			http.NotFound(w, r)
			return false
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="`+file+`"`)
		http.ServeFile(w, r, filepath.Join(e.cloud.dir, file))
		return false
	}
	if path == "/api/register" || path == "/api/login" || path == "/api/reset" || path == "/api/logout" {
		if r.Method != "POST" {
			fail(w, 405, "仅支持 POST")
			return false
		}
		e.auth(w, r, strings.TrimPrefix(path, "/api/"))
		return false
	}
	if path == "/api/session" {
		ok := false
		if c, err := r.Cookie(e.cloud.cookieName()); err == nil {
			e.mu.Lock()
			ok = e.db.Cloud.Expires[tokenDigest(c.Value)] > time.Now().Unix()
			e.mu.Unlock()
		}
		respond(w, 200, reply{"loggedIn": ok})
		return false
	}
	if r.Method == "POST" && strings.HasPrefix(path, "/api/") {
		c, err := r.Cookie(e.cloud.cookieName())
		if err != nil {
			fail(w, 401, "请登录")
			return false
		}
		if !e.guard.limit("write:"+tokenDigest(c.Value), 200, time.Minute) {
			fail(w, 429, "操作过于频繁")
			return false
		}
	}
	return true
}

var handleRE = regexp.MustCompile("^[a-z][a-z0-9_]{2,23}$")

func passwordHash(pw, salt string) string {
	key, err := pbkdf2.Key(sha256.New, pw, []byte(salt), 600000, 32)
	if err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(key)
}
func (e *endpoint) auth(w http.ResponseWriter, r *http.Request, action string) {
	const age = 7 * 24 * 3600
	cookie := &http.Cookie{Name: e.cloud.cookieName(), Path: "/", Secure: !e.cloud.dev, HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: age}
	if action == "logout" {
		if c, err := r.Cookie(cookie.Name); err == nil {
			e.mu.Lock()
			k := tokenDigest(c.Value)
			delete(e.db.Push, k)
			delete(e.db.Devices, k)
			delete(e.db.Sessions, k)
			delete(e.db.Cloud.Expires, k)
			err = e.save()
			e.mu.Unlock()
			if err != nil {
				fail(w, 500, "退出失败")
				return
			}
		}
		cookie.MaxAge = -1
		http.SetCookie(w, cookie)
		respond(w, 200, reply{})
		return
	}
	var in struct{ Handle, Password, Name, Code, Recovery string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&in) != nil {
		fail(w, 400, "请检查输入")
		return
	}
	handle := strings.ToLower(strings.TrimSpace(in.Handle))
	name := strings.TrimSpace(in.Name)
	if !handleRE.MatchString(handle) || len(in.Password) > 256 || utf8.RuneCountInString(in.Password) < 10 || !validString(name, 40) || strings.ContainsAny(name, "\r\n") {
		fail(w, 400, "账号需以字母开头，共 3–24 位。密码至少 10 位，昵称最多 40 字。")
		return
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if x := r.Header.Get("X-Forwarded-For"); x != "" && !e.cloud.dev {
		parts := strings.Split(x, ",")
		v := strings.TrimSpace(parts[len(parts)-1])
		if h, _, err := net.SplitHostPort(v); err == nil {
			v = h
		}
		if net.ParseIP(v) != nil {
			ip = v
		}
	}
	g := &e.guard
	if !g.limit("ip:"+ip, 30, 10*time.Minute) || !g.limit("user:"+handle, 12, 10*time.Minute) || action == "register" && !g.limit("reg:"+ip, 10, time.Hour) {
		fail(w, 429, "尝试次数过多，请稍后再试")
		return
	}
	g.Lock()
	if g.hashing {
		g.Unlock()
		fail(w, 429, "登录服务忙，请稍后再试")
		return
	}
	g.hashing = true
	g.Unlock()
	defer func() { g.Lock(); g.hashing = false; g.Unlock() }()
	e.mu.Lock()
	record, exists := e.db.Cloud.Logins[handle]
	e.mu.Unlock()
	if !exists {
		record = loginRecord{"u_" + randomKey(), randomKey(), ""}
	}
	hash := passwordHash(in.Password, record.Salt)
	e.mu.Lock()
	defer e.mu.Unlock()
	db := &e.db
	ac := db.Cloud
	if action == "reset" {
		rec := db.security(record.UID)
		if !exists || !rec.consumeRecovery(in.Recovery) {
			fail(w, 401, "账号或恢复码无效")
			return
		}
		record.Hash = hash
		ac.Logins[handle] = record
		rec.OTP = ""
		rec.Last = 0
		rec.Codes = nil
		rec.Pending = ""
		for session, id := range db.Sessions {
			if id == record.UID {
				db.expireDevice(session)
			}
		}
	} else if action == "register" {
		if exists {
			fail(w, 409, "该账号已被注册")
			return
		}
		if len(ac.Logins) >= 500 {
			fail(w, 503, "当前注册人数已达上限")
			return
		}
		if name == "" {
			name = handle
		}
		record.Hash = hash
		ac.Logins[handle] = record
		db.Users = append(db.Users, profile{ID: record.UID, Name: name, Handle: handle, Avatar: fmt.Sprintf("a%d", len(db.Users)%16+1)})
		db.makeChat([]string{record.UID}, "")
	} else if !exists || subtle.ConstantTimeCompare([]byte(hash), []byte(record.Hash)) != 1 {
		fail(w, 401, "账号或密码错误")
		return
	}
	if action == "login" {
		rec := db.security(record.UID)
		if rec.OTP != "" && !rec.verify(in.Code) && !rec.consumeRecovery(in.Code) {
			fail(w, 401, "请输入有效的动态验证码或恢复码")
			return
		}
	}
	now := time.Now().Unix()
	for key, t := range ac.Expires {
		if t <= now {
			delete(ac.Expires, key)
			delete(db.Push, key)
			delete(db.Devices, key)
			delete(db.Sessions, key)
		}
	}
	cookie.Value = randomKey()
	key := tokenDigest(cookie.Value)
	db.Sessions[key] = record.UID
	ac.Expires[key] = now + age
	if db.Devices == nil {
		db.Devices = map[string]deviceInfo{}
	}
	db.Devices[key] = deviceInfo{Name: deviceName(r.UserAgent()), Created: now * 1000}
	if err := e.save(); err != nil {
		fail(w, 500, "保存账号失败")
		return
	}
	http.SetCookie(w, cookie)
	respond(w, 200, reply{"ok": true})
}
func (ac *accounts) friends(a, b string) bool {
	return ac == nil || a == b || contains(ac.Contacts[a], b)
}
func (db *database) visible(uid, peer string) bool {
	if db.Cloud.friends(uid, peer) {
		return true
	}
	for _, c := range db.Chats {
		if contains(c.Members, uid) && contains(c.Members, peer) {
			return true
		}
	}
	return false
}
func (db *database) cloudAllows(uid, action string, in params) bool {
	ac := db.Cloud
	switch action {
	case "access", "lan", "join":
		return false
	case "signal":
		return ac.friends(uid, in.To)
	case "chat", "edit":
		for _, v := range append(in.Members, in.Add...) {
			if !ac.friends(uid, v) {
				return false
			}
		}
	case "like", "comment", "removePost":
		for _, m := range db.Posts {
			if m.ID == in.ID {
				return ac.friends(uid, m.From)
			}
		}
		return false
	}
	return true
}
func (db *database) friendAction(uid, action string, in params) (reply, error) {
	ac := db.Cloud
	if action == "friend" {
		id := ac.Logins[strings.ToLower(strings.TrimSpace(in.ID))].UID
		if id == "" || id == uid || ac.friends(uid, id) {
			return nil, errors.New("未找到账号或已经是好友")
		}
		if !validString(in.Text, 120) {
			return nil, errors.New("验证消息最多 120 字")
		}
		if db.Greetings == nil {
			db.Greetings = map[string]string{}
		}
		db.Greetings[id+"/"+uid] = strings.TrimSpace(in.Text)
		if !contains(ac.Pending[id], uid) {
			ac.Pending[id] = append(ac.Pending[id], uid)
		}
		return reply{}, nil
	}
	for i, id := range ac.Pending[uid] {
		if id != in.ID {
			continue
		}
		delete(db.Greetings, uid+"/"+id)
		ac.Pending[uid] = append(ac.Pending[uid][:i], ac.Pending[uid][i+1:]...)
		if in.Enabled != nil && *in.Enabled {
			ac.Contacts[id] = append(ac.Contacts[id], uid)
			ac.Contacts[uid] = append(ac.Contacts[uid], id)
			return reply{"id": db.makeChat([]string{uid, id}, "")}, nil
		}
		return reply{}, nil
	}
	return nil, errors.New("好友请求不存在")
}
