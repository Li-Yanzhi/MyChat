package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

const databaseName = "mychat.sqlite"

// Documents contain application metadata only. Messages are append-only in
// position, with updates for revocation, votes and reactions.
const schema = `
CREATE TABLE IF NOT EXISTS app_state (
 id INTEGER PRIMARY KEY CHECK(id=1), document BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
 kind TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>=0)
);
CREATE TABLE IF NOT EXISTS messages (
 id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, seq INTEGER NOT NULL,
 sender_id TEXT NOT NULL, created_ms INTEGER NOT NULL, file_id TEXT REFERENCES attachments(id),
 payload BLOB NOT NULL, UNIQUE(chat_id,seq)
);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(chat_id,sender_id,created_ms);
`

type storage struct {
	*sql.DB
	localPath, mirror string
	modified          map[string]int64
	rows              map[string][]byte
	files             map[string]upload
}

func (a *app) loadStorage() (err error) {
	path, err := filepath.Abs(filepath.Join(a.dir, databaseName))
	if err != nil {
		return err
	}
	marker := path + ".initialized"
	_, markErr := os.Stat(marker)
	if markErr != nil && !os.IsNotExist(markErr) {
		return markErr
	}
	mirror := ""
	if os.Getenv("MYCHAT_SNAPSHOT") == "1" {
		mirror = path
		workspace, err := os.MkdirTemp("", "mychat-db-")
		if err != nil {
			return err
		}
		path = filepath.Join(workspace, databaseName)
		if err = copyPrivate(mirror, path); err != nil && (!os.IsNotExist(err) || markErr == nil) {
			return err
		}
	}
	flags := os.O_RDWR
	if markErr != nil {
		flags |= os.O_CREATE
	}
	f, err := os.OpenFile(path, flags, 0600)
	if err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	a.disk = &storage{db, path, mirror, map[string]int64{}, map[string][]byte{}, map[string]upload{}}
	defer func() {
		if err != nil {
			db.Close()
		}
	}()
	if _, err = db.Exec("PRAGMA journal_mode=DELETE"); err != nil {
		return err
	}
	if _, err = db.Exec(schema); err != nil {
		return err
	}
	var doc []byte
	err = db.QueryRow("SELECT document FROM app_state WHERE id=1").Scan(&doc)
	initial := errors.Is(err, sql.ErrNoRows)
	if initial {
		if markErr == nil {
			return errors.New("数据库缺少状态记录，拒绝覆盖")
		}
		doc, err = os.ReadFile(filepath.Join(a.dir, "chat.json"))
		if os.IsNotExist(err) {
			a.db = database{Format: 1, Users: []profile{{ID: ownerID, Name: "我", Avatar: "a1"}}, Sessions: map[string]string{}, Chats: []chat{newChat([]string{ownerID}, "")}, Posts: []post{}, Files: map[string]upload{}}
			err = nil
		}
	}
	if err != nil {
		return err
	}
	if doc != nil {
		if err = json.Unmarshal(doc, &a.db); err != nil {
			return fmt.Errorf("读取聊天数据失败: %w", err)
		}
	}
	if a.db.Format != 1 || a.db.Sessions == nil || a.db.user(ownerID) == nil || a.db.Files == nil {
		return errors.New("无法识别聊天数据格式")
	}
	a.db.upgradeGroups()
	if initial {
		if err = a.checkAttachments(); err != nil {
			return err
		}
		if err = a.save(); err != nil {
			return fmt.Errorf("无法导入聊天记录，原文件未修改: %w", err)
		}
	} else {
		if err = a.readRows(); err != nil {
			return err
		}
		a.saved, err = json.Marshal(a.db)
		if err != nil {
			return err
		}
	}
	// Do not silently reimport stale JSON after a database is lost.
	if markErr != nil {
		return replaceFile(marker, []byte("1\n"))
	}
	return nil
}

func (a *app) readRows() error {
	rows, err := a.disk.Query("SELECT id,owner_id,name,kind,mime,size FROM attachments")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var f upload
		if err = rows.Scan(&f.ID, &f.Owner, &f.Name, &f.Kind, &f.MIME, &f.Size); err != nil {
			return err
		}
		a.db.Files[f.ID] = f
		a.disk.files[f.ID] = f
	}
	if err = rows.Err(); err != nil {
		return err
	}
	chats := map[string]*chat{}
	for i := range a.db.Chats {
		c := &a.db.Chats[i]
		c.Messages = []message{}
		chats[c.ID] = c
	}
	msgs, err := a.disk.Query("SELECT id,chat_id,seq,payload FROM messages ORDER BY chat_id,seq")
	if err != nil {
		return err
	}
	defer msgs.Close()
	for msgs.Next() {
		var id, chatID string
		var pos int
		var payload []byte
		var m message
		if err = msgs.Scan(&id, &chatID, &pos, &payload); err != nil {
			return err
		}
		c := chats[chatID]
		if c == nil || len(c.Messages) != pos || json.Unmarshal(payload, &m) != nil || m.ID != id {
			return errors.New("消息记录损坏")
		}
		c.Messages = append(c.Messages, m)
		a.disk.rows[id] = payload
	}
	return msgs.Err()
}

func (s *storage) commit(db database, version int64) error {
	tx, err := s.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for id, f := range db.Files {
		if existing, ok := s.files[id]; ok {
			if existing != f {
				return errors.New("附件记录不可修改")
			}
			continue
		}
		if id != f.ID || filepath.Base(id) != id || len(id) < 3 || id[:2] != "f_" {
			return errors.New("附件编号无效")
		}
		if _, err = tx.Exec("INSERT INTO attachments(id,owner_id,name,kind,mime,size) VALUES(?,?,?,?,?,?)", id, f.Owner, f.Name, f.Kind, f.MIME, f.Size); err != nil {
			return err
		}
	}
	meta := db
	meta.Chats = append([]chat{}, db.Chats...)
	meta.Files = map[string]upload{}
	changed := map[string][]byte{}
	for i, c := range meta.Chats {
		meta.Chats[i].Messages = nil
		for pos, m := range c.Messages {
			b, err := json.Marshal(m)
			if err != nil {
				return err
			}
			if bytes.Equal(s.rows[m.ID], b) {
				continue
			}
			query := `INSERT INTO messages(id,chat_id,seq,sender_id,created_ms,file_id,payload) VALUES(?,?,?,?,?,NULLIF(?,''),?)`
			if _, ok := s.rows[m.ID]; ok {
				query += ` ON CONFLICT(id) DO UPDATE SET file_id=excluded.file_id,payload=excluded.payload WHERE messages.chat_id=excluded.chat_id AND messages.seq=excluded.seq`
			}
			result, err := tx.Exec(query, m.ID, c.ID, pos, m.From, m.At, m.File, b)
			if err != nil {
				return err
			}
			if n, err := result.RowsAffected(); err != nil || n != 1 {
				return errors.New("消息顺序冲突")
			}
			changed[m.ID] = b
		}
	}
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT OR REPLACE INTO app_state(id,document) VALUES(1,?)", data); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	// A single writer owns the private local file. Never acknowledge a write
	// until the durable replacement succeeds. Fail closed on snapshot loss.
	if s.mirror != "" {
		raw, err := os.ReadFile(s.localPath)
		if err == nil {
			err = replaceFile(s.mirror, raw)
		}
		if err != nil {
			s.DB.Close()
			return fmt.Errorf("snapshot failure: %w", err)
		}
	}
	for id, b := range changed {
		s.modified[id] = version
		s.rows[id] = b
	}
	for id, f := range db.Files {
		s.files[id] = f
	}
	return nil
}
