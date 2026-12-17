package main

import (
	"crypto/subtle"
	"errors"
	"github.com/pquerna/otp/totp"
	"strings"
	"time"
)

type securityRecord struct {
	Public  string   `json:"public,omitempty"`
	OTP     string   `json:"otp,omitempty"`
	Pending string   `json:"pending,omitempty"`
	Until   int64    `json:"until,omitempty"`
	Last    int64    `json:"last,omitempty"`
	Codes   []string `json:"codes,omitempty"`
}

func (db *database) security(uid string) *securityRecord {
	if r := db.Security[uid]; r != nil {
		return r
	}
	return &securityRecord{}
}

func (db *database) expireDevice(k string) {
	delete(db.Push, k)
	delete(db.Devices, k)
	delete(db.Cloud.Expires, k)
	delete(db.Sessions, k)
}

func (r *securityRecord) consumeRecovery(code string) bool {
	if len(code) < 20 {
		return false
	}
	digest := tokenDigest(strings.TrimSpace(code))
	for i, v := range r.Codes {
		if subtle.ConstantTimeCompare([]byte(v), []byte(digest)) == 1 {
			r.Codes = append(r.Codes[:i], r.Codes[i+1:]...)
			return true
		}
	}
	return false
}
func (r *securityRecord) verify(code string) bool {
	if r.OTP == "" || len(code) != 6 {
		return false
	}
	step := time.Now().Unix() / 30
	for _, n := range []int64{step, step - 1, step + 1} {
		expected, err := totp.GenerateCode(r.OTP, time.Unix(30*n, 0))
		if err == nil && n > r.Last && subtle.ConstantTimeCompare([]byte(code), []byte(expected)) == 1 {
			r.Last = n
			return true
		}
	}
	return false
}
func (r *securityRecord) issueCodes() []string {
	codes := make([]string, 6)
	r.Codes = nil
	for i := range codes {
		codes[i] = randomKey()
		r.Codes = append(r.Codes, tokenDigest(codes[i]))
	}
	return codes
}
func (db *database) securityAction(uid, action string, in params) (reply, error) {
	u := db.user(uid)
	login := db.Cloud.Logins[u.Handle]
	if login.UID != uid || in.Actor != uid || len(in.Password) > 256 || subtle.ConstantTimeCompare([]byte(passwordHash(in.Password, login.Salt)), []byte(login.Hash)) != 1 {
		return nil, errors.New("请核对当前密码")
	}
	copyRecord := *db.security(uid)
	r := &copyRecord
	out := reply{}
	if r.OTP != "" && !r.verify(in.Code) {
		return nil, errors.New("需要新的动态验证码")
	}
	switch action {
	case "registerKey":
		if r.Public != "" || !strings.HasPrefix(in.Text, "-----BEGIN PGP PUBLIC KEY BLOCK-----") || len(in.Text) > 4096 || strings.Contains(in.Text, "PRIVATE") {
			return nil, errors.New("身份已存在或公钥无效")
		}
		r.Public = in.Text
	case "securitySetup":
		if r.OTP != "" {
			return nil, errors.New("已启用")
		}
		k, err := totp.Generate(totp.GenerateOpts{Issuer: "MyChat", AccountName: u.Handle})
		if err != nil {
			return nil, err
		}
		r.Pending = k.Secret()
		r.Until = time.Now().Unix() + 600
		out["secret"] = k.Secret()
		out["url"] = k.URL()
	case "setOTP":
		if r.OTP != "" || r.Pending == "" || r.Until < time.Now().Unix() {
			return nil, errors.New("请重新设置")
		}
		next := securityRecord{OTP: r.Pending}
		if !next.verify(in.Code) {
			return nil, errors.New("验证码错误")
		}
		r.OTP = r.Pending
		r.Pending = ""
		r.Last = next.Last
		out["codes"] = r.issueCodes()
	case "disableOTP":
		r.OTP = ""
		r.Last = 0
		r.Pending = ""
	case "recoveryCodes":
		out["codes"] = r.issueCodes()
	}
	if db.Security == nil {
		db.Security = map[string]*securityRecord{}
	}
	db.Security[uid] = r
	return out, nil
}
