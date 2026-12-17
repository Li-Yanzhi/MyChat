package main

import (
	"cmp"
	"slices"
	"strings"
	"time"
)

type deviceInfo struct {
	Name    string `json:"name"`
	Created int64  `json:"created"`
}
type deviceRow struct {
	deviceInfo
	ID      string `json:"id"`
	Current bool   `json:"current"`
	Until   int64  `json:"until"`
}

func deviceName(ua string) string {
	switch {
	case strings.Contains(ua, "MyChatMac/"):
		return "MyChat · macOS"
	case strings.Contains(ua, "MyChatWindows/"):
		return "MyChat · Windows"
	}
	os := ""
	for _, s := range []string{"iPad", "iPhone", "Android", "Macintosh", "Windows", "Linux"} {
		if strings.Contains(ua, s) {
			os = " · " + s
			break
		}
	}
	for _, pair := range [][2]string{{"Edg/", "Edge"}, {"Firefox/", "Firefox"}, {"Chrome/", "Chrome"}, {"Safari/", "Safari"}} {
		if strings.Contains(ua, pair[0]) {
			return pair[1] + os
		}
	}
	return "浏览器" + os
}
func (db *database) deviceList(uid, session string) reply {
	rows := []deviceRow{}
	now := time.Now().Unix()
	for key, owner := range db.Sessions {
		if owner != uid || db.Cloud.Expires[key] <= now {
			continue
		}
		info := db.Devices[key]
		if info.Name == "" {
			info.Name = "旧版登录"
		}
		rows = append(rows, deviceRow{info, tokenDigest("device/" + key), key == session, db.Cloud.Expires[key] * 1000})
	}
	slices.SortFunc(rows, func(a, b deviceRow) int {
		if a.Current != b.Current {
			if a.Current {
				return -1
			}
			return 1
		}
		return cmp.Compare(b.Created, a.Created)
	})
	return reply{"items": rows}
}
func (db *database) removeDevice(uid, session, id string) bool {
	for key, owner := range db.Sessions {
		if owner == uid && key != session && db.Cloud.Expires[key] > time.Now().Unix() && tokenDigest("device/"+key) == id {
			delete(db.Push, key)
			delete(db.Devices, key)
			delete(db.Cloud.Expires, key)
			delete(db.Sessions, key)
			return true
		}
	}
	return false
}
