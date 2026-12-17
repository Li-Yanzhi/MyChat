package main

import (
	"encoding/base64"
	"errors"
	webpush "github.com/SherClockHolmes/webpush-go"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type pushDevice = webpush.Subscription
type pushKeys struct{ Private, Public string }

func validPush(d pushDevice) bool {
	u, err := url.Parse(d.Endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || len(d.Endpoint) > 2048 {
		return false
	}
	host := u.Hostname()
	trusted := host == "fcm.googleapis.com" || host == "updates.push.services.mozilla.com" || host == "web.push.apple.com" || strings.HasSuffix(host, ".notify.windows.com")
	auth, e := base64.RawURLEncoding.DecodeString(d.Keys.Auth)
	point, f := base64.RawURLEncoding.DecodeString(d.Keys.P256dh)
	return trusted && e == nil && f == nil && len(auth) == 16 && len(point) == 65
}
func (e *endpoint) pushConfig(action, session string, in params) (reply, error) {
	db := &e.db
	if db.Vapid == nil {
		priv, pub, err := webpush.GenerateVAPIDKeys()
		if err != nil {
			return nil, err
		}
		db.Vapid = &pushKeys{priv, pub}
		if err = e.save(); err != nil {
			return nil, err
		}
	}
	if action == "subscribe" {
		if !validPush(in.Subscription) {
			return nil, errors.New("当前浏览器的推送服务暂不支持")
		}
		if db.Push == nil {
			db.Push = map[string]pushDevice{}
		}
		for id, d := range db.Push {
			if d.Endpoint == in.Subscription.Endpoint {
				delete(db.Push, id)
			}
		}
		db.Push[session] = in.Subscription
	} else if action == "unsubscribe" {
		delete(db.Push, session)
	}
	if action != "pushConfig" {
		if err := e.save(); err != nil {
			return nil, err
		}
	}
	_, enabled := db.Push[session]
	return reply{"public": db.Vapid.Public, "enabled": enabled}, nil
}

var pushLimit = make(chan struct{}, 12)

func (e *endpoint) notifyMembers(uid, chatID string) {
	if e.db.Vapid == nil {
		return
	}
	c := e.db.chat(uid, chatID)
	if c == nil {
		return
	}
	keys := *e.db.Vapid
	for k, d := range e.db.Push {
		target := e.db.Sessions[k]
		if target == uid || !contains(c.Members, target) || e.db.Cloud.Expires[k] <= time.Now().Unix() {
			continue
		}
		select {
		case pushLimit <- struct{}{}:
		default:
			return
		}
		go func() {
			defer func() { <-pushLimit }()
			client := &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, err := webpush.SendNotification([]byte("MyChat"), &d, &webpush.Options{Subscriber: "https://" + e.host, VAPIDPrivateKey: keys.Private, VAPIDPublicKey: keys.Public, TTL: 3600, HTTPClient: client})
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode == 410 || resp.StatusCode == 404 {
					e.mu.Lock()
					defer e.mu.Unlock()
					if e.db.Push[k].Endpoint == d.Endpoint {
						delete(e.db.Push, k)
						_ = e.save()
					}
				}
			}
		}()
	}
}
