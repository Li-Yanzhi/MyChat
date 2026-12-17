package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	ownerID  = "owner"
	maxText  = 16000
	maxPrefs = 10 << 20
)

type profile struct {
	Verification string `json:"verification,omitempty"`
	Region       string `json:"region,omitempty"`
	Gender       string `json:"gender,omitempty"`
	Handle       string `json:"handle,omitempty"`
	ID           string `json:"id"`
	Name         string `json:"name"`
	Avatar       string `json:"avatar"`
	Bio          string `json:"bio,omitempty"`
	Online       bool   `json:"online"`
	Callable     bool   `json:"callable"`
	Blocked      bool   `json:"blocked,omitempty"`
}

type chat struct {
	Meeting    int                `json:"meeting,omitempty"`
	Receipts   map[string]receipt `json:"receipts,omitempty"`
	DeltaCount *int               `json:"deltaCount,omitempty"`
	Leader     string             `json:"leader,omitempty"`
	Notice     string             `json:"notice,omitempty"`
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	Members    []string           `json:"members"`
	Messages   []message          `json:"messages"`
}

type message struct {
	Poll      *groupPoll        `json:"poll,omitempty"`
	Reactions map[string]string `json:"reactions,omitempty"`
	Mentions  []string          `json:"mentions,omitempty"`
	ID        string            `json:"id"`
	From      string            `json:"from"`
	At        int64             `json:"at"`
	Text      string            `json:"text"`
	Kind      string            `json:"kind"`
	File      string            `json:"file,omitempty"`
	Name      string            `json:"name,omitempty"`
	Size      int64             `json:"size,omitempty"`
	Reply     string            `json:"reply,omitempty"`
	Revoked   bool              `json:"revoked,omitempty"`
}

type post struct {
	ID       string    `json:"id"`
	From     string    `json:"from"`
	At       int64     `json:"at"`
	Text     string    `json:"text"`
	Files    []string  `json:"files"`
	Likes    []string  `json:"likes"`
	Comments []comment `json:"comments"`
}

type comment struct {
	From string `json:"from"`
	At   int64  `json:"at"`
	Text string `json:"text"`
}

type fileInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	Kind string `json:"kind"`
}

type upload struct {
	fileInfo
	Owner string `json:"owner"`
	MIME  string `json:"mime"`
}

type database struct {
	Security    map[string]*securityRecord `json:"security,omitempty"`
	Push        map[string]pushDevice      `json:"push,omitempty"`
	Vapid       *pushKeys                  `json:"vapid,omitempty"`
	ReadPrivate map[string]bool            `json:"readPrivate,omitempty"`
	Devices     map[string]deviceInfo      `json:"devices,omitempty"`
	Greetings   map[string]string          `json:"greetings,omitempty"`
	GroupLinks  map[string]groupInvite     `json:"groupLinks,omitempty"`
	Orders      map[string]*pointOrder     `json:"pointOrders,omitempty"`
	Cloud       *accounts                  `json:"cloud,omitempty"`
	Format      int                        `json:"format"`
	Users       []profile                  `json:"users"`
	Sessions    map[string]string          `json:"sessions"` // SHA-256(token) -> account ID
	Chats       []chat                     `json:"chats"`
	Posts       []post                     `json:"posts"`
	Files       map[string]upload          `json:"files"`
}

// All mutable state is protected by mu. File transfers and long polls wait outside this lock.
type app struct {
	chunks sync.Mutex
	rooms  map[string]map[byte]*participant
	mu     sync.Mutex
	dir    string

	disk       *storage
	epoch      string
	db         database
	saved      []byte
	lastSeen   map[string]time.Time
	nextExpiry int64
	version    int64
	changed    chan struct{}
	stopped    chan struct{}

	calls callHub
	guard cloudGuard
}

func randomKey() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func tokenDigest(s string) string {
	digest := sha256.Sum256([]byte(s))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

func openApp(dir string) (*app, error) {
	if err := os.MkdirAll(filepath.Join(dir, "files"), 0700); err != nil {
		return nil, err
	}
	a := &app{
		epoch: randomKey(), dir: dir, lastSeen: make(map[string]time.Time), version: time.Now().UnixMilli(),
		changed: make(chan struct{}), stopped: make(chan struct{}),
	}
	if err := a.loadStorage(); err != nil {
		return nil, err
	}
	go a.updatePresence()
	return a, nil
}

// New files are created with mode 0600. A failed save never truncates the
// previous database or leaves a partially written file in its place.
func replaceFile(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".pending-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// save commits one validated mutation. Restore the last committed snapshot on
// disk errors so a subsequent request cannot observe an unsuccessful mutation.
func (a *app) save() error {
	b, err := json.Marshal(a.db)
	if a.db.Cloud != nil && len(b) > 32<<20 {
		err = errors.New("云端存储已满")
	}
	if err == nil {
		err = a.disk.commit(a.db, a.version+1)
	}
	if err != nil {
		if a.saved != nil {
			var previous database
			if unmarshalErr := json.Unmarshal(a.saved, &previous); unmarshalErr != nil {
				panic(unmarshalErr)
			}
			previous.upgradeGroups()
			a.db = previous
		}
		return errors.New("保存失败，请检查可用磁盘空间和目录权限")
	}
	a.saved = b
	a.bump()
	return nil
}

func (a *app) bump() {
	a.version++
	close(a.changed)
	a.changed = make(chan struct{})
}

func (a *app) touch(uid string) {
	if _, ok := a.lastSeen[uid]; !ok {
		a.bump()
	}
	a.lastSeen[uid] = time.Now()
}

func (a *app) updatePresence() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-a.stopped:
			return
		case now := <-t.C:
			a.mu.Lock()
			for id, last := range a.lastSeen {
				if now.Sub(last) > 45*time.Second {
					delete(a.lastSeen, id)
					a.bump()
				}
			}
			a.expireCalls(now)
			if a.nextExpiry != 0 && now.UnixMilli() >= a.nextExpiry {
				a.nextExpiry = 0
				a.bump()
			}
			a.mu.Unlock()
		}
	}
}

func (a *app) close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	close(a.stopped)
	a.disk.Close()
	if a.disk.mirror != "" {
		os.Remove(a.disk.localPath)
		os.Remove(filepath.Dir(a.disk.localPath))
	}

}

func (db *database) user(id string) *profile {
	for i := range db.Users {
		if db.Users[i].ID == id {
			return &db.Users[i]
		}
	}
	return nil
}

func (db *database) chat(uid, id string) *chat {
	for i := range db.Chats {
		if db.Chats[i].ID == id && contains(db.Chats[i].Members, uid) {
			return &db.Chats[i]
		}
	}
	return nil
}

func contains(ids []string, id string) bool {
	for _, s := range ids {
		if id == s {
			return true
		}
	}
	return false
}

func newChat(users []string, name string) chat {
	if len(users) < 3 {
		name = ""
	}
	leader := ""
	if len(users) > 2 {
		leader = users[0]
	}
	return chat{Leader: leader, ID: "c_" + randomKey(), Members: users, Name: name, Messages: []message{}}
}

func (db *database) makeChat(members []string, name string) string {
	if len(members) <= 2 {
		for _, c := range db.Chats {
			if c.Leader == "" && len(members) == len(c.Members) && contains(c.Members, members[0]) && contains(c.Members, members[len(members)-1]) {
				return c.ID
			}
		}
	}
	c := newChat(members, name)
	db.Chats = append(db.Chats, c)
	return c.ID
}

func (db *database) addMembers(current, add []string) ([]string, error) {
	set := append([]string(nil), current...)
	for _, id := range add {
		if db.user(id) == nil {
			return nil, errors.New("找不到联系人")
		}
		if !contains(set, id) {
			set = append(set, id)
		}
	}
	return set, nil
}

func (a *app) prefsPath(uid string) string {
	return filepath.Join(a.dir, "prefs-"+uid+".json")
}

func (a *app) prefs(uid string) ([]byte, error) {
	prefs, err := os.ReadFile(a.prefsPath(uid))
	if os.IsNotExist(err) {
		prefs = []byte("{}")
	} else if err != nil || !validPrefs(prefs) {
		return nil, errors.New("读取个人设置失败")
	}
	return prefs, nil
}
func (a *app) state(uid string, since int64) ([]byte, error) {
	prefs, err := a.prefs(uid)
	if err != nil {
		return nil, err
	}
	wallet := a.db.wallet(uid, time.Now().UnixMilli())
	if wallet.next > 0 && (a.nextExpiry == 0 || wallet.next < a.nextExpiry) {
		a.nextExpiry = wallet.next
	}
	s := struct {
		Epoch       string      `json:"epoch"`
		ReadPrivate bool        `json:"readPrivate"`
		Wallet      pointWallet `json:"wallet"`
		Version     int64       `json:"version"`
		Me          string      `json:"me"`
		Users       []profile   `json:"users"`
		Chats       []chat      `json:"chats"`
		Posts       []post      `json:"posts"`

		PrefsTag string          `json:"prefsTag"`
		Prefs    json.RawMessage `json:"prefs"`
		Signals  []callEvent     `json:"signals"`
		Requests []profile       `json:"requests,omitempty"`
	}{a.epoch, a.db.ReadPrivate[uid], wallet, a.version, uid, append([]profile{}, a.db.Users...), []chat{}, a.db.Posts, tokenDigest(string(prefs)), prefs, a.signalsFor(uid), nil}
	for i := range s.Users {
		if uid != ownerID {
			s.Users[i].Blocked = false
		}
		_, s.Users[i].Online = a.lastSeen[s.Users[i].ID]
		s.Users[i].Callable = s.Users[i].Online && a.calls.available[s.Users[i].ID]
	}
	for _, c := range a.db.Chats {
		if contains(c.Members, uid) {
			c.Meeting = len(a.rooms[c.ID])
			c.Receipts = publicReceipts(c, uid, a.db.ReadPrivate)
			if since > 0 {
				count := len(c.Messages)
				c.DeltaCount = &count
				updates := []message{}
				for _, m := range c.Messages {
					if a.disk.modified[m.ID] > since {
						updates = append(updates, m)
					}
				}
				c.Messages = updates
			}
			s.Chats = append(s.Chats, c)
		}
	}
	if ac := a.db.Cloud; ac != nil {
		s.Posts = []post{}
		for _, m := range a.db.Posts {
			if ac.friends(uid, m.From) {
				s.Posts = append(s.Posts, m)
			}
		}
		visible := []profile{}
		for _, u := range s.Users {
			if a.db.visible(uid, u.ID) {
				visible = append(visible, u)
			}
			if contains(ac.Pending[uid], u.ID) {
				s.Requests = append(s.Requests, profile{ID: u.ID, Name: u.Name, Handle: u.Handle, Avatar: "a1", Verification: a.db.Greetings[uid+"/"+u.ID]})
			}
		}
		s.Users = visible
	}

	return json.Marshal(s)
}

func validPrefs(b []byte) bool {
	b = bytes.TrimSpace(b)
	return len(b) > 0 && b[0] == '{' && json.Valid(b)
}

func validString(s string, limit int) bool {
	return utf8.RuneCountInString(s) <= limit && !strings.ContainsRune(s, '\x00')
}
