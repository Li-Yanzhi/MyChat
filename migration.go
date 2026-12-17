package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Run under the instance lock before the first shared-volume cutover.
// Only a verified on-disk copy can be promoted. Never edit legacy data.
func stageMigration(dir string) error {
	if os.Getenv("MYCHAT_SNAPSHOT") != "1" {
		return nil
	}
	for _, name := range []string{databaseName, databaseName + ".initialized"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return nil
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	original, err := os.ReadFile(filepath.Join(dir, "chat.json"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var db database
	if err = json.Unmarshal(original, &db); err != nil {
		return err
	}
	if db.Cloud == nil {
		return errors.New("需要云端数据目录")
	}
	db.upgradeGroups()
	trial, err := os.MkdirTemp("", "mychat-trial-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(trial)
	if err = os.Mkdir(filepath.Join(trial, "files"), 0700); err != nil {
		return err
	}
	for id := range db.Files {
		if !strings.HasPrefix(id, "f_") || filepath.Base(id) != id {
			return errors.New("附件编号错误")
		}
		if err = copyPrivate(filepath.Join(dir, "files", id), filepath.Join(trial, "files", id)); err != nil {
			return err
		}
	}
	for _, u := range db.Users {
		if filepath.Base(u.ID) != u.ID {
			return errors.New("账号编号错误")
		}
		file := "prefs-" + u.ID + ".json"
		if err = copyPrivate(filepath.Join(dir, file), filepath.Join(trial, file)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err = replaceFile(filepath.Join(trial, "chat.json"), original); err != nil {
		return err
	}
	rollback := filepath.Join(trial, "restore")
	if err = maintain(trial, ""); err != nil {
		return err
	}
	if err = maintain(trial, rollback); err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(rollback, "chat.json"))
	if err != nil {
		return err
	}
	expected, err := json.Marshal(db)
	if err != nil || !bytes.Equal(expected, data) {
		return errors.New("迁移后数据校验不一致")
	}
	snapshot, err := os.ReadFile(filepath.Join(trial, databaseName))
	if err != nil {
		return err
	}
	backup, err := os.MkdirTemp(dir, "pre-migration-")
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(trial)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "prefs-") || entry.Name() == "chat.json" {
			if err = copyPrivate(filepath.Join(trial, entry.Name()), filepath.Join(backup, entry.Name())); err != nil {
				return err
			}
		}
	}
	return replaceFile(filepath.Join(dir, databaseName), snapshot)
}
