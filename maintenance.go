package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

func (a *app) checkAttachments() error {
	for id, meta := range a.db.Files {
		if filepath.Base(id) != id || meta.ID != id {
			return errors.New("附件编号错误")
		}
		info, err := os.Lstat(filepath.Join(a.dir, "files", id))
		if err != nil || !info.Mode().IsRegular() || info.Size() != meta.Size {
			return fmt.Errorf("附件丢失或长度异常 %s", id)
		}
	}
	return nil
}

// Maintenance uses the same exclusive lock as the HTTP server. Work on
// a stopped copy. Export never overwrites an existing directory.
func maintain(dir, dest string) error {
	if _, err := os.Stat(filepath.Join(dir, databaseName)); os.IsNotExist(err) {
		if _, err = os.Stat(filepath.Join(dir, "chat.json")); err != nil {
			return errors.New("未找到数据库或旧版 chat.json")
		}
	}
	lock, err := os.OpenFile(filepath.Join(dir, "server.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errors.New("数据目录正在使用")
	}
	a, err := openApp(dir)
	if err != nil {
		return err
	}
	defer a.close()
	a.mu.Lock()
	defer a.mu.Unlock()
	var result string
	if err = a.disk.QueryRow("PRAGMA integrity_check").Scan(&result); err != nil || result != "ok" {
		return errors.New("数据库完整性校验失败")
	}
	if err = a.checkAttachments(); err != nil {
		return err
	}
	fmt.Printf("Verified %d chats, %d messages, %d attachments\n", len(a.db.Chats), len(a.disk.rows), len(a.db.Files))
	if dest == "" {
		return nil
	}
	if err = os.Mkdir(dest, 0700); err != nil {
		return err
	}
	if err = os.Mkdir(filepath.Join(dest, "files"), 0700); err != nil {
		return err
	}
	for id := range a.db.Files {
		name := filepath.Join("files", id)
		if err = copyPrivate(filepath.Join(dir, name), filepath.Join(dest, name)); err != nil {
			return err
		}
	}
	for _, u := range a.db.Users {
		if filepath.Base(u.ID) != u.ID {
			return errors.New("无效账号")
		}
		src := a.prefsPath(u.ID)
		if err = copyPrivate(src, filepath.Join(dest, filepath.Base(src))); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	// Write this last so a failed copy cannot appear to be a complete backup.
	return replaceFile(filepath.Join(dest, "chat.json"), a.saved)
}
func copyPrivate(src, dst string) error {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err = io.Copy(out, f); err == nil {
		err = out.Sync()
	}
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	return err
}
