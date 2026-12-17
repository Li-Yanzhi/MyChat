package main

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const maxFile = int64(50 << 20)

func (db *database) readable(uid, id string) (upload, bool) {
	f, ok := db.Files[id]
	if !ok || uid == "" {
		return upload{}, false
	}
	if f.Owner == uid {
		return f, true
	}
	for _, u := range db.Users {
		if u.Avatar == id && db.visible(uid, u.ID) {
			return f, true
		}
	}
	for _, p := range db.Posts {
		if contains(p.Files, id) && db.Cloud.friends(uid, p.From) {
			return f, true
		}
	}
	for _, c := range db.Chats {
		if !contains(c.Members, uid) {
			continue
		}
		for _, m := range c.Messages {
			if m.File == id {
				return f, true
			}
		}
	}
	return upload{}, false
}

// Serve only recognized media inline. Never trust the extension, client MIME
// type, or embedded HTML/SVG as active content on the application's origin.
func mediaType(head []byte, hint, name string) (string, string) {
	ct := http.DetectContentType(head)
	hint, _, _ = mime.ParseMediaType(hint)
	switch ct {
	case "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp":
		return "image", ct
	case "audio/mpeg", "audio/wave", "audio/ogg", "audio/aiff", "audio/x-wav":
		return "voice", ct
	case "video/mp4", "video/webm":
		if strings.HasPrefix(hint, "audio/") || strings.EqualFold(filepath.Ext(name), ".m4a") {
			return "voice", strings.Replace(ct, "video/", "audio/", 1)
		}
		return "video", ct
	case "application/ogg":
		if hint == "video/ogg" {
			return "video", hint
		}
		return "voice", "audio/ogg"
	}
	if len(head) >= 12 && string(head[4:8]) == "ftyp" {
		switch string(head[8:12]) {
		case "M4A ", "M4B ":
			return "voice", "audio/mp4"
		case "avif", "avis":
			return "image", "image/avif"
		case "heic", "heix", "hevc", "hevx", "mif1":
			return "image", "image/heic"
		case "qt  ":
			return "video", "video/quicktime"
		case "isom", "mp41", "mp42", "M4V ":
			if strings.HasPrefix(hint, "audio/") {
				return "voice", "audio/mp4"
			}
			return "video", "video/mp4"
		}
	}
	return "file", "application/octet-stream"
}

func safeName(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." {
		return "附件"
	}
	if runes := []rune(name); len(runes) > 240 {
		name = string(runes[:240])
	}
	return name
}

func (e *endpoint) uploadFile(w http.ResponseWriter, r *http.Request, uid, session string) {
	actor, key := r.Header.Get("X-MyChat-Actor"), r.Header.Get("X-MyChat-Request")
	if key != "" && (uid != actor || !noncePattern.MatchString(key)) {
		fail(w, 403, "账号或文件请求编号无效")
		return
	}
	limit := maxFile
	if e.cloud != nil {
		limit = 10 << 20
		if !e.guard.reserveUpload() {
			fail(w, 429, "上传繁忙，请稍后重试")
			return
		}
		defer e.guard.endUpload()
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	parts, err := r.MultipartReader()
	if err != nil {
		fail(w, 400, "需要 multipart 文件表单")
		return
	}
	part, err := parts.NextPart()
	if err != nil || part.FormName() != "file" || part.FileName() == "" {
		fail(w, 400, "请选择一个文件")
		return
	}
	id := "f_" + randomKey()
	if key != "" {
		id = "f_" + tokenDigest("upload/" + uid + "/" + key)[:32]
		e.mu.Lock()
		existing, found := e.db.Files[id]
		e.mu.Unlock()
		if found && existing.Owner == uid {
			respond(w, 200, existing.fileInfo)
			return
		}
	}
	path := filepath.Join(e.dir, "files", id)
	offset, total := int64(0), int64(0)
	pathIn := path
	flags := os.O_CREATE | os.O_EXCL | os.O_RDWR
	if raw := r.Header.Get("X-Upload-Total"); raw != "" {
		total, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || total <= 0 || total > limit || key == "" {
			fail(w, 400, "无效的总长度")
			return
		}
		offset, err = strconv.ParseInt(r.Header.Get("X-Upload-Offset"), 10, 64)
		if err != nil || offset < 0 || offset >= total {
			fail(w, 400, "无效的上传位置")
			return
		}
		// Read the bounded chunk before acquiring the filesystem lock.
		chunk, err := io.ReadAll(io.LimitReader(part, (1<<20)+1))
		if err != nil || len(chunk) == 0 || len(chunk) > 1<<20 || int64(len(chunk))+offset > total {
			fail(w, 400, "分片无效")
			return
		}
		e.chunks.Lock()
		defer e.chunks.Unlock()
		e.mu.Lock()
		prior, found := e.db.Files[id]
		e.mu.Unlock()
		if found {
			respond(w, 200, prior.fileInfo)
			return
		}
		dir := filepath.Join(e.dir, "pending")
		if os.MkdirAll(dir, 0700) != nil {
			fail(w, 500, "上传暂存失败")
			return
		}
		prefix := tokenDigest(uid)[:16] + "-"
		pathIn = filepath.Join(dir, prefix+id)
		var used, personal int64
		entries, err := os.ReadDir(dir)
		if err != nil {
			fail(w, 500, "无法检查分片")
			return
		}
		for _, entry := range entries {
			if info, err := entry.Info(); err == nil {
				if time.Since(info.ModTime()) > 24*time.Hour {
					os.Remove(filepath.Join(dir, entry.Name()))
					continue
				}
				used += info.Size()
				if strings.HasPrefix(entry.Name(), prefix) {
					personal += info.Size()
				}
			}
		}
		size := int64(0)
		if st, err := os.Stat(pathIn); err == nil {
			size = st.Size()
		}
		if size != offset && size < total {
			respond(w, 200, reply{"offset": size})
			return
		}
		if size < total {
			if used+int64(len(chunk)) > 100<<20 || personal+int64(len(chunk)) > 20<<20 {
				fail(w, 413, "分片空间不足")
				return
			}
			f, err := os.OpenFile(pathIn, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				fail(w, 500, "分片暂存失败")
				return
			}
			_, err = f.Write(chunk)
			if err == nil {
				err = f.Sync()
			}
			f.Close()
			if err != nil {
				fail(w, 500, "无法保存分片")
				return
			}
			size += int64(len(chunk))
			if size < total {
				respond(w, 200, reply{"offset": size})
				return
			}
		}
		flags = os.O_RDWR
	}
	f, err := os.OpenFile(pathIn, flags, 0600)
	if err != nil {
		fail(w, 500, "无法创建附件")
		return
	}
	keep := false
	defer func() {
		_ = f.Close()
		if !keep {
			_ = os.Remove(path)
		}
	}()
	size := total
	if total == 0 {
		size, err = io.Copy(f, io.LimitReader(part, limit+1))
	} else if err = os.Rename(pathIn, path); err != nil {
		keep = true
		fail(w, 500, "无法合并分片")
		return
	}
	if size > limit && e.cloud != nil {
		fail(w, 413, "单个附件不能超过 10 MB")
		return
	}
	if size > maxFile {
		fail(w, 413, "单个附件不能超过 50 MB")
		return
	}
	if err != nil || f.Sync() != nil {
		fail(w, 500, "上传中断或可用空间不足")
		return
	}
	head := make([]byte, 512)
	n, err := f.ReadAt(head, 0)
	if err != nil && err != io.EOF {
		fail(w, 500, "无法读取附件")
		return
	}
	name := safeName(part.FileName())
	kind, ct := mediaType(head[:n], part.Header.Get("Content-Type"), name)
	info := fileInfo{ID: id, Name: name, Size: size, Kind: kind}

	e.mu.Lock()
	if !e.allowed(uid) || e.db.Sessions[session] != uid {
		e.mu.Unlock()
		fail(w, 403, "请重新登录")
		return
	}
	if e.cloud != nil {
		var total, personal int64
		count := 0
		for _, file := range e.db.Files {
			total += file.Size
			if file.Owner == uid {
				personal += file.Size
				count++
			}
		}
		if total+size > 350<<20 || personal+size > 50<<20 || count >= 1000 {
			e.mu.Unlock()
			fail(w, 413, "附件存储空间已满")
			return
		}
	}
	e.db.Files[id] = upload{info, uid, ct}
	err = e.save()
	e.mu.Unlock()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	keep = true
	respond(w, 200, info)
}

func (e *endpoint) download(w http.ResponseWriter, r *http.Request, uid, id string) {
	e.mu.Lock()
	info, ok := e.db.readable(uid, id)
	ok = ok && e.allowed(uid)
	e.mu.Unlock()
	if !ok {
		fail(w, 404, "找不到附件或没有访问权限")
		return
	}
	f, err := os.Open(filepath.Join(e.dir, "files", id))
	if err != nil {
		fail(w, 404, "附件已丢失")
		return
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil || stat.Size() != info.Size {
		fail(w, 500, "附件损坏")
		return
	}
	disposition := "inline"
	if info.Kind == "file" || r.URL.Query().Get("download") == "1" {
		disposition = "attachment"
	}
	w.Header().Set("Content-Type", info.MIME)
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": info.Name}))
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("ETag", fmt.Sprintf("%q", id))
	http.ServeContent(w, r, info.Name, stat.ModTime(), f)
}
