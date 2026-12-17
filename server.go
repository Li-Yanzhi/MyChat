package main

import (
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed web
var client embed.FS

type endpoint struct {
	*app
	host  string
	cloud *cloudSite
}

func (a *app) server(host string) *http.Server {
	return &http.Server{
		Addr:              host,
		Handler:           &endpoint{app: a, host: host},
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 3 * time.Minute,
		WriteTimeout: 5 * time.Minute, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10,
	}
}

type reply map[string]any

func respond(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, why string) {
	respond(w, status, reply{"error": why})
}

func (e *endpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	ws := ""
	if e.cloud != nil {
		ws = " wss://" + e.host
		if e.cloud.dev {
			ws = " ws://" + e.host
		}
	}
	h.Set("Content-Security-Policy", "default-src 'none'; worker-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' blob: data:"+ws+"; img-src 'self' blob: data:; font-src 'self' data:; media-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
	if e.cloud == nil || !e.cloudRoute(w, r) {
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/") {
		path := strings.TrimPrefix(r.URL.Path, "/")
		if path == "" {
			path = "index.html"
		}
		if !fs.ValidPath(path) || r.Method != "GET" && r.Method != "HEAD" {
			http.NotFound(w, r)
			return
		}
		asset := path
		if path == "qr/codec.wasm" {
			asset = "qr/codec.gz"
		}
		info, err := fs.Stat(client, "web/"+asset)
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		if path == "qr/codec.wasm" {
			b, _ := client.ReadFile("web/qr/codec.gz")
			w.Header().Set("Content-Type", "application/wasm")
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(b)
			return
		}
		http.ServeFileFS(w, r, client, "web/"+path)
		return
	}
	action := strings.TrimPrefix(r.URL.Path, "/api/")
	fileRead := strings.HasPrefix(action, "file/") && (r.Method == "GET" || r.Method == "HEAD")
	token := ""
	if cookie, err := r.Cookie(e.cloud.cookieName()); err == nil {
		token = cookie.Value
	}
	digest := tokenDigest(token)
	e.mu.Lock()
	uid := e.db.Sessions[digest]
	valid := len(token) == 32 && e.db.Cloud.Expires[digest] > time.Now().Unix() && e.allowed(uid)
	if valid {
		e.touch(uid)
	}
	e.mu.Unlock()
	if !valid {
		fail(w, 401, "登录已失效，请重新登录")
		return
	}
	switch {
	case action == "state" && r.Method == "GET":
		e.poll(w, r, uid, digest)
	case action == "meeting" && r.Method == "GET":
		e.meeting(w, r, uid, digest)
	case action == "relay" && r.Method == "GET":
		e.mediaRelay(w, r, uid, digest)
	case fileRead:
		e.download(w, r, uid, strings.TrimPrefix(action, "file/"))
	case r.Method != "POST":
		fail(w, 405, "不支持此请求方法")
	case action == "upload":
		e.uploadFile(w, r, uid, digest)
	default:
		e.postAction(w, r, uid, action, digest)
	}
}

// Caller holds mu. Recheck after reads that may outlast a permission change.
func (e *endpoint) allowed(uid string) bool {
	u := e.db.user(uid)
	return u != nil && !u.Blocked
}

func (e *endpoint) poll(w http.ResponseWriter, r *http.Request, uid, session string) {
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	e.mu.Lock()
	if e.allowed(uid) && r.URL.Query().Has("callable") {
		e.advertise(uid, r.URL.Query().Get("callable") == "1")
	}
	if e.version == since {
		changed := e.changed
		e.mu.Unlock()
		timer := time.NewTimer(15 * time.Second)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-e.stopped:
			return
		case <-timer.C:
		case <-changed:
		}
		e.mu.Lock()
	}
	if e.db.Sessions[session] != uid || e.db.Cloud.Expires[session] <= time.Now().Unix() {
		e.mu.Unlock()
		fail(w, 401, "登录已失效，请重新登录")
		return
	}
	if !e.allowed(uid) {
		e.mu.Unlock()
		fail(w, 403, "当前账号无法访问，请重新登录")
		return
	}
	if e.version == since {
		e.mu.Unlock()
		respond(w, 200, reply{"version": since})
		return
	}
	if r.URL.Query().Get("epoch") != e.epoch || since > e.version {
		since = 0
	}
	b, err := e.state(uid, since)
	e.mu.Unlock()
	if err != nil {
		fail(w, 500, "读取聊天数据失败")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(b)
}

func (e *endpoint) postAction(w http.ResponseWriter, r *http.Request, uid, action, session string) {
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" {
		fail(w, 415, "请使用 JSON 请求")
		return
	}
	limit := int64(256 << 10)
	if action == "prefs" {
		limit = maxPrefs
		if e.cloud != nil {
			limit = 512 << 10
		}
	} else if action == "signal" {
		limit = 100 << 10
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		fail(w, 413, "请求内容过大或不完整")
		return
	}
	if !validPrefs(body) {
		fail(w, 400, "无效的 JSON 对象")
		return
	}
	var in params
	if action != "prefs" && json.Unmarshal(body, &in) != nil {
		fail(w, 400, "请求参数有误")
		return
	}
	e.mu.Lock()
	var out any
	status := 200
	switch {
	case e.db.Sessions[session] != uid || e.db.Cloud.Expires[session] <= time.Now().Unix():
		status, err = 401, errors.New("登录已失效，请重新登录")
	case !e.allowed(uid):
		status, err = 403, errors.New("当前账号无法访问，请重新登录")
	case !e.db.cloudAllows(uid, action, in):
		status, err = 403, errors.New("仅限好友或会话成员使用")
	case action == "pushConfig" || action == "subscribe" || action == "unsubscribe":
		out, err = e.pushConfig(action, session, in)
		if err != nil {
			status = 400
		}
	case action == "security":
		keys := map[string]string{}
		for id, rec := range e.db.Security {
			if rec.Public != "" && e.db.visible(uid, id) {
				keys[id] = rec.Public
			}
		}
		if c := e.db.chat(uid, in.Chat); c != nil {
			if m := c.findMessage(in.ID); m != nil && m.Kind == "sealed" {
				keys[m.From] = e.db.security(m.From).Public
			}
		}
		me := e.db.security(uid)
		out = reply{"keys": keys, "otp": me.OTP != "", "codes": len(me.Codes)}
	case (action == "registerKey" || action == "setOTP" || action == "securitySetup" || action == "disableOTP" || action == "recoveryCodes") && !e.guard.limit("security:"+uid, 12, 10*time.Minute):
		status, err = 429, errors.New("请稍后重试")
	case action == "ack":
		var changed bool
		changed, err = e.db.ack(uid, in)
		if err != nil {
			status = 400
		} else if changed {
			if err = e.save(); err != nil {
				status = 500
			}
		}
		out = reply{}
	case action == "devices":
		out = e.db.deviceList(uid, session)
	case action == "signoutDevice":
		if !e.db.removeDevice(uid, session, in.ID) {
			status, err = 400, errors.New("请选择其他已登录的设备")
		} else if err = e.save(); err != nil {
			status = 500
		} else {
			out = reply{}
		}
	case action == "signal":
		out, err = e.queueSignal(uid, session, in.callInput)
		if err != nil {
			status = 400
		}
	case action == "prefs":
		tag := r.Header.Get("X-MyChat-Prefs")
		if tag != "" {
			if r.Header.Get("X-MyChat-Actor") != uid {
				status, err = 403, errors.New("账号已改变")
				break
			}
			current, readErr := e.prefs(uid)
			if readErr != nil {
				status, err = 500, readErr
				break
			}
			if tag != tokenDigest(string(current)) {
				status, err = 409, errors.New("设置已在其他设备更新")
				break
			}
		}
		if replaceFile(e.prefsPath(uid), body) != nil {
			err = errors.New("保存个人设置失败")
			status = 500
		} else if tag != "" {
			e.bump()
		}
		out = reply{"prefsTag": tokenDigest(string(body)), "version": e.version}
	default:
		previousCount := -1
		if c := e.db.chat(uid, in.Chat); c != nil {
			previousCount = len(c.Messages)
		}
		out, err = e.mutate(uid, action, in)
		if err != nil {
			status = 400
		} else if err = e.save(); err != nil {
			status = 500
		} else if c := e.db.chat(uid, in.Chat); c != nil && previousCount >= 0 && len(c.Messages) > previousCount {
			e.notifyMembers(uid, in.Chat)
		}
	}
	e.mu.Unlock()
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	respond(w, status, out)
}
