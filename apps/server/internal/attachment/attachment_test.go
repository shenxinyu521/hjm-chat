package attachment

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"io/fs"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/db"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn, err := config.TestDatabaseURL()
	must(t, err)
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := "attachment_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	cfg.ConnConfig.RuntimeParams["hjm.test_schema"] = schema
	cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	t.Cleanup(pool.Close)
	var database, active string
	must(t, pool.QueryRow(ctx, "SELECT current_database()").Scan(&database))
	if database != cfg.ConnConfig.Database || !strings.HasSuffix(database, "_test") {
		t.Fatal("refusing to run outside the dedicated test database")
	}
	_, err = pool.Exec(ctx, `DO $$ BEGIN
        EXECUTE format('CREATE SCHEMA %I', current_setting('hjm.test_schema'));
    END $$`)
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := pool.Exec(ctx, `DO $$ BEGIN
            IF current_schema() IS DISTINCT FROM current_setting('hjm.test_schema')
               OR current_schema() !~ '^attachment_test_[0-9a-f]{32}$' THEN
                RAISE EXCEPTION 'unexpected attachment test schema';
            END IF;
            EXECUTE format('DROP SCHEMA %I CASCADE', current_setting('hjm.test_schema'));
        END $$`)
		if err != nil {
			t.Errorf("clean up attachment test schema: %v", err)
		}
	})
	must(t, pool.QueryRow(ctx, "SELECT current_schema()").Scan(&active))
	if active != schema {
		t.Fatalf("unexpected test schema %q", active)
	}
	t.Logf("PostgreSQL %s / %s", database, schema)
	must(t, db.Migrate(ctx, pool))
	return pool
}

type fixture struct {
	pool                                  *pgxpool.Pool
	dir                                   string
	service                               *Service
	router                                http.Handler
	owner, member, outsider, conversation uuid.UUID
}

func setup(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		pool: testPool(t), dir: t.TempDir(), owner: uuid.New(), member: uuid.New(),
		outsider: uuid.New(), conversation: uuid.New(),
	}
	f.exec(t, `INSERT INTO users (id, username, email, display_name, password_hash) VALUES
        ($1, 'owner', 'owner@example.invalid', 'Owner', 'fixture'),
        ($2, 'member', 'member@example.invalid', 'Member', 'fixture'),
        ($3, 'other', 'other@example.invalid', 'Other', 'fixture')`, f.owner, f.member, f.outsider)
	f.exec(t, `INSERT INTO conversations (id, kind, created_by) VALUES ($1, 'group', $2)`, f.conversation, f.owner)
	// A matching Agent UUID alone must not grant a human access.
	f.exec(t, `INSERT INTO conversation_members (conversation_id, actor_kind, actor_id) VALUES
        ($1, 'human', $2), ($1, 'human', $3), ($1, 'agent', $4)`, f.conversation, f.owner, f.member, f.outsider)
	f.service = NewService(f.pool, config.Config{
		UploadDir: f.dir, MaxUploadBytes: 25 << 20, JWTSecret: strings.Repeat("t", 32),
	})
	tokens := map[string]uuid.UUID{"Bearer owner": f.owner, "Bearer member": f.member, "Bearer other": f.outsider}
	tryAuth := func(r *http.Request) (uuid.UUID, bool) {
		id, ok := tokens[r.Header.Get("Authorization")]
		return id, ok
	}
	type authKey struct{}
	require := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id, ok := tryAuth(r)
			if !ok {
				if err := protocol.WriteError(w, 401, "unauthorized", "Authentication required", nil); err != nil {
					t.Errorf("write test auth response: %v", err)
				}
				return
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authKey{}, id)))
		})
	}
	router := chi.NewRouter()
	NewHTTPHandler(f.service).MountRoutes(router, require, func(ctx context.Context) (uuid.UUID, bool) {
		id, ok := ctx.Value(authKey{}).(uuid.UUID)
		return id, ok
	}, tryAuth)
	f.router = router
	return f
}

func (f *fixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	_, err := f.pool.Exec(t.Context(), sql, args...)
	must(t, err)
}

func countFiles(t *testing.T, dir string) int {
	t.Helper()
	count := 0
	must(t, filepath.WalkDir(dir, func(_ string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			count++
		}
		return err
	}))
	return count
}

func (f *fixture) checkStorage(t *testing.T, want int) {
	t.Helper()
	var rows int
	must(t, f.pool.QueryRow(t.Context(), "SELECT count(*) FROM attachments").Scan(&rows))
	if files := countFiles(t, f.dir); files != want || rows != want {
		t.Fatalf("want %d stored attachments, got %d files and %d rows", want, files, rows)
	}
}

func pngBytes(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	must(t, png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 7, 4))))
	return b.Bytes()
}

// Send file first, with a deliberately untrustworthy Content-Type.
func multipartRequest(t *testing.T, name string, data []byte, fields ...string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	body.Grow(len(data) + 1024)
	mw := multipart.NewWriter(&body)
	if data != nil {
		header := make(textproto.MIMEHeader)
		header.Set("Content-Disposition", mime.FormatMediaType("form-data", map[string]string{"name": "file", "filename": name}))
		header.Set("Content-Type", "image/png")
		part, err := mw.CreatePart(header)
		must(t, err)
		_, err = part.Write(data)
		must(t, err)
	}
	for i := 0; i < len(fields); i += 2 {
		must(t, mw.WriteField(fields[i], fields[i+1]))
	}
	must(t, mw.Close())
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/attachments", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func (f *fixture) serve(t *testing.T, req *http.Request, token string, status int, code string) *httptest.ResponseRecorder {
	t.Helper()
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s %s: want %d, got %d (%.200q)", req.Method, req.URL.Path, status, w.Code, w.Body.Bytes())
	}
	if code != "" {
		var apiErr protocol.APIError
		must(t, json.Unmarshal(w.Body.Bytes(), &apiErr))
		if apiErr.Error.Code != code || apiErr.Error.Message == "" || w.Header().Get("ETag") != "" {
			t.Fatalf("expected %s error without object metadata, got %s", code, w.Body)
		}
	}
	return w
}

func (f *fixture) upload(t *testing.T, req *http.Request) protocol.Attachment {
	t.Helper()
	w := f.serve(t, req, "owner", 201, "")
	var resp protocol.AttachmentResponse
	dec := json.NewDecoder(w.Body)
	dec.DisallowUnknownFields()
	must(t, dec.Decode(&resp))
	a := resp.Attachment
	if a.ID == uuid.Nil || a.UploaderID != f.owner || a.CreatedAt.IsZero() || a.URL == "" || a.SizeBytes < 1 {
		t.Fatalf("incomplete attachment: %+v", a)
	}
	return a
}

func (f *fixture) get(t *testing.T, path, token, etag string, status int, code string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	return f.serve(t, req, token, status, code)
}

func TestUploadPNGAndSignedDownload(t *testing.T) {
	f := setup(t)
	data := pngBytes(t)
	before := time.Now()
	a := f.upload(t, multipartRequest(t, `../dir\图"片.png`, data, "kind", "image", "conversation_id", f.conversation.String()))
	if a.Kind != "image" || a.Filename != "图片.png" || a.MIMEType != "image/png" || a.SizeBytes != int64(len(data)) ||
		a.Width == nil || *a.Width != 7 || a.Height == nil || *a.Height != 4 ||
		a.ConversationID == nil || *a.ConversationID != f.conversation {
		t.Fatalf("wrong PNG metadata: %+v", a)
	}
	f.checkStorage(t, 1)
	var key, digest string
	var width, height int
	must(t, f.pool.QueryRow(t.Context(), "SELECT storage_key, sha256, width, height FROM attachments WHERE id=$1", a.ID).
		Scan(&key, &digest, &width, &height))
	stored, err := os.ReadFile(filepath.Join(f.dir, key))
	must(t, err)
	if !bytes.Equal(stored, data) || digest != fmt.Sprintf("%x", sha256.Sum256(data)) || width != 7 || height != 4 {
		t.Fatal("stored content, digest or dimensions differ from upload")
	}
	u, err := url.Parse(a.URL)
	must(t, err)
	exp, err := strconv.ParseInt(u.Query().Get("exp"), 10, 64)
	must(t, err)
	sig := u.Query().Get("sig")
	if u.IsAbs() || u.Path != "/api/v1/attachments/"+a.ID.String() || len(sig) != 64 ||
		exp < before.Add(24*time.Hour).Unix() || exp > time.Now().Add(24*time.Hour).Unix() {
		t.Fatal("expected a relative, 24-hour signed URL")
	}
	etag := `"` + digest + `"`
	w := f.get(t, a.URL, "", "", 200, "")
	if !bytes.Equal(w.Body.Bytes(), data) || w.Header().Get("Content-Type") != "image/png" ||
		w.Header().Get("Content-Disposition") != "inline" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
		w.Header().Get("Cache-Control") != "private, max-age=3600" || w.Header().Get("ETag") != etag ||
		w.Header().Get("Content-Length") != strconv.Itoa(len(data)) {
		t.Fatalf("wrong signed download response: %v", w.Header())
	}
	for _, validator := range []string{etag, `"unrelated", W/` + etag, "*"} {
		cached := f.get(t, a.URL, "", validator, 304, "")
		if cached.Body.Len() != 0 || cached.Header().Get("ETag") != etag || cached.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal("invalid conditional response")
		}
	}
	f.get(t, a.URL, "", `"unrelated"`, 200, "")
	forced := f.get(t, a.URL+"&download=true", "", "", 200, "")
	if forced.Header().Get("Content-Disposition") != `attachment; filename="图片.png"` {
		t.Fatal("download=true did not force attachment")
	}
	badSig := strings.Replace(a.URL, sig, strings.Repeat("0", 64), 1)
	for _, bad := range []string{
		badSig, f.service.SignURL(a.ID, -time.Hour), strings.Replace(a.URL, a.ID.String(), uuid.NewString(), 1),
		fmt.Sprintf("%s?exp=%d&sig=%s", u.Path, exp+1, sig), u.Path + "?sig=" + sig, u.Path + "?exp=0",
		u.Path + "?exp=NaN&sig=x", a.URL + "&sig=" + sig, a.URL + "&exp=1",
	} {
		f.get(t, bad, "", etag, 403, "forbidden")
	}
	f.get(t, u.Path, "", etag, 401, "unauthorized")
	f.get(t, u.Path, "other", etag, 403, "forbidden")
	f.get(t, u.Path, "member", etag, 304, "")
	f.get(t, u.Path, "member", "", 200, "")
	f.get(t, badSig, "member", "", 200, "")
	f.get(t, u.Path, "owner", "", 200, "")
	f.get(t, u.Path+"?download=invalid", "owner", "", 400, "invalid_request")
	f.get(t, "/api/v1/attachments/invalid", "owner", "", 400, "invalid_request")
	f.get(t, "/api/v1/attachments/"+uuid.NewString(), "owner", "", 404, "not_found")
	must(t, f.service.objects.Delete(t.Context(), key))
	f.get(t, a.URL, "", etag, 404, "not_found")
}

func TestRasterFormatsAndAvatarAccess(t *testing.T) {
	f := setup(t)
	img := image.NewRGBA(image.Rect(0, 0, 11, 8))
	var jpg, anim bytes.Buffer
	must(t, jpeg.Encode(&jpg, img, nil))
	must(t, gif.Encode(&anim, img, nil))
	// A legal APP1 segment pushes JPEG dimensions beyond the 512-byte sniff.
	longJPEG := append([]byte{0xff, 0xd8, 0xff, 0xe1, 0x04, 0x02}, make([]byte, 1024)...)
	longJPEG = append(longJPEG, jpg.Bytes()[2:]...)
	webp, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	must(t, err)
	for _, tc := range []struct {
		kind, mime string
		data       []byte
	}{
		{"image", "image/jpeg", longJPEG},
		{"avatar", "image/gif", anim.Bytes()},
		{"avatar", "image/webp", webp},
	} {
		t.Run(tc.mime, func(t *testing.T) {
			a := f.upload(t, multipartRequest(t, "claimed.png", tc.data, "kind", tc.kind))
			if string(a.Kind) != tc.kind || a.MIMEType != tc.mime || a.ConversationID != nil {
				t.Fatalf("wrong detected metadata: %+v", a)
			}
			if tc.mime == "image/webp" {
				if a.Width != nil || a.Height != nil {
					t.Fatal("expected null WebP dimensions")
				}
			} else if a.Width == nil || a.Height == nil || *a.Width != 11 || *a.Height != 8 {
				t.Fatal("invalid decoded dimensions")
			}
			path := "/api/v1/attachments/" + a.ID.String()
			f.get(t, path, "", "", 401, "unauthorized")
			if tc.kind == "avatar" {
				f.get(t, path, "other", "", 200, "")
			} else {
				f.get(t, path, "other", "", 403, "forbidden")
			}
			w := f.get(t, a.URL, "", "", 200, "")
			if !bytes.Equal(w.Body.Bytes(), tc.data) || w.Header().Get("Content-Type") != tc.mime ||
				w.Header().Get("Content-Disposition") != "inline" {
				t.Fatal("unsafe or incomplete raster response")
			}
		})
	}
}

func TestFilesAlwaysDownload(t *testing.T) {
	f := setup(t)
	for _, data := range [][]byte{[]byte("ordinary text"), []byte("<html><script>alert(1)</script></html>"), pngBytes(t)} {
		a := f.upload(t, multipartRequest(t, `..\folder\a"b.txt`, data, "kind", "file"))
		if a.Kind != "file" || a.Filename != "ab.txt" || a.MIMEType != http.DetectContentType(data) {
			t.Fatalf("invalid file metadata: %+v", a)
		}
		path := "/api/v1/attachments/" + a.ID.String()
		f.get(t, path, "member", "", 403, "forbidden")
		f.get(t, path, "invalid", "", 401, "unauthorized")
		for _, w := range []*httptest.ResponseRecorder{
			f.get(t, path, "owner", "", 200, ""), f.get(t, a.URL+"&download=false", "", "", 200, ""),
		} {
			if w.Header().Get("Content-Disposition") != `attachment; filename="ab.txt"` ||
				w.Header().Get("X-Content-Type-Options") != "nosniff" || !bytes.Equal(w.Body.Bytes(), data) {
				t.Fatal("file served inline or content changed")
			}
		}
	}
	// An inconsistent legacy row must not enable inline HTML or inject headers.
	a := f.upload(t, multipartRequest(t, "photo.png", pngBytes(t), "kind", "image"))
	f.exec(t, "UPDATE attachments SET mime_type='text/html', filename=$2 WHERE id=$1", a.ID, "x\"\r\nBad: yes")
	w := f.get(t, a.URL, "", "", 200, "")
	if w.Header().Get("Content-Disposition") != `attachment; filename="xBad: yes"` {
		t.Fatalf("unsafe legacy row: %v", w.Header())
	}
}

func TestEmptyFilenameOverHTTP(t *testing.T) {
	f := setup(t)
	server := httptest.NewServer(f.router)
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	data := bytes.Repeat([]byte("file content\n"), 50000)
	form := multipartRequest(t, "", data, "kind", "file")
	req, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/api/v1/attachments", form.Body)
	must(t, err)
	req.Header.Set("Content-Type", form.Header.Get("Content-Type"))
	req.Header.Set("Authorization", "Bearer owner")
	res, err := server.Client().Do(req)
	must(t, err)
	var response protocol.AttachmentResponse
	err = json.NewDecoder(res.Body).Decode(&response)
	must(t, res.Body.Close())
	must(t, err)
	a := response.Attachment
	if res.StatusCode != 201 || a.Filename != "file" || a.SizeBytes != int64(len(data)) {
		t.Fatalf("unnamed file: HTTP %d, metadata %+v", res.StatusCode, a)
	}
	req, err = http.NewRequestWithContext(ctx, "GET", server.URL+a.URL, nil)
	must(t, err)
	res, err = server.Client().Do(req)
	must(t, err)
	got, err := io.ReadAll(res.Body)
	must(t, res.Body.Close())
	must(t, err)
	if res.StatusCode != 200 || res.Header.Get("Content-Disposition") != `attachment; filename="file"` ||
		!bytes.Equal(got, data) {
		t.Fatalf("invalid wire download: HTTP %d, %v", res.StatusCode, res.Header)
	}
}

func TestRejectedUploads(t *testing.T) {
	f := setup(t)
	for _, tc := range []struct {
		name   string
		data   []byte
		fields []string
		status int
		code   string
	}{
		{"image HTML", []byte("<!DOCTYPE html><html>"), []string{"kind", "image"}, 415, "unsupported_media_type"},
		{"avatar HTML", []byte("<script>bad()</script>"), []string{"kind", "avatar"}, 415, "unsupported_media_type"},
		{"image SVG", []byte("<svg xmlns='http://www.w3.org/2000/svg'/>"), []string{"kind", "image"}, 415, "unsupported_media_type"},
		{"avatar SVG", []byte("<?xml version=\"1.0\"?><svg/>"), []string{"kind", "avatar"}, 415, "unsupported_media_type"},
		{"corrupt PNG", []byte("\x89PNG\r\n\x1a\n"), []string{"kind", "image"}, 400, "invalid_media"},
		{"corrupt JPEG", []byte("\xff\xd8\xff"), []string{"kind", "avatar"}, 400, "invalid_media"},
		{"corrupt GIF", []byte("GIF89a"), []string{"kind", "image"}, 400, "invalid_media"},
		{"empty file", []byte{}, []string{"kind", "file"}, 400, "invalid_request"},
		{"missing file", nil, []string{"kind", "image"}, 400, "invalid_request"},
		{"missing kind", pngBytes(t), nil, 400, "invalid_request"},
		{"invalid kind", pngBytes(t), []string{"kind", "video"}, 400, "invalid_request"},
		{"duplicate kind", pngBytes(t), []string{"kind", "image", "kind", "file"}, 400, "invalid_request"},
		{"extra field", pngBytes(t), []string{"kind", "file", "storage_key", "other"}, 400, "invalid_request"},
		{"invalid UUID", pngBytes(t), []string{"kind", "file", "conversation_id", "abc"}, 400, "invalid_request"},
		{"empty UUID", pngBytes(t), []string{"kind", "file", "conversation_id", ""}, 400, "invalid_request"},
		{"unknown conversation", pngBytes(t), []string{"kind", "file", "conversation_id", uuid.NewString()}, 403, "forbidden"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.serve(t, multipartRequest(t, "picture.png", tc.data, tc.fields...), "owner", tc.status, tc.code)
			f.checkStorage(t, 0)
		})
	}
	f.serve(t, multipartRequest(t, "x", pngBytes(t), "kind", "image"), "", 401, "unauthorized")
	r := httptest.NewRequestWithContext(t.Context(), "POST", "/api/v1/attachments", strings.NewReader("bad body"))
	f.serve(t, r, "owner", 400, "invalid_request")
	f.checkStorage(t, 0)
}

func TestUploadSizeLimits(t *testing.T) {
	f := setup(t)
	f.service.maxUploadBytes = 1 << 20
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	data := make([]byte, (15<<20)+(128<<10))
	copy(data, pngBytes(t))
	stored := 0
	for _, tc := range []struct {
		kind  string
		limit int
	}{
		{"file", 1 << 20}, {"avatar", 5 << 20}, {"image", 15 << 20},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			a := f.upload(t, multipartRequest(t, "x", data[:tc.limit], "kind", tc.kind))
			if a.SizeBytes != int64(tc.limit) {
				t.Fatal("exact-limit upload truncated")
			}
			stored++
			f.serve(t, multipartRequest(t, "x", data[:tc.limit+1], "kind", tc.kind), "owner", 413, "file_too_large")
			f.checkStorage(t, stored)
			if countFiles(t, temp) != 0 {
				t.Fatal("multipart temporary file leaked")
			}
		})
	}
	for _, knownLength := range []bool{true, false} {
		req := multipartRequest(t, "x", data, "kind", "image")
		if !knownLength {
			req.ContentLength = -1 // force a streaming MaxBytesReader failure
		}
		f.serve(t, req, "owner", 413, "file_too_large")
		f.checkStorage(t, stored)
		if countFiles(t, temp) != 0 {
			t.Fatal("multipart file leaked when request exceeded the body limit")
		}
	}
}

func TestMalformedMultipartCleanup(t *testing.T) {
	f := setup(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	for _, tc := range []string{"truncated", "duplicate file", "unknown field", "oversized kind"} {
		t.Run(tc, func(t *testing.T) {
			var body bytes.Buffer
			mw := multipart.NewWriter(&body)
			part, err := mw.CreateFormFile("file", "large.txt")
			must(t, err)
			_, err = part.Write(bytes.Repeat([]byte("x"), 600<<10))
			must(t, err)
			switch tc {
			case "truncated": // EOF before the terminating boundary
			case "duplicate file":
				_, err = mw.CreateFormFile("file", "second.txt")
				must(t, err)
				must(t, mw.WriteField("kind", "file"))
			case "unknown field":
				must(t, mw.WriteField("extra", "value"))
				must(t, mw.WriteField("kind", "file"))
			case "oversized kind":
				must(t, mw.WriteField("kind", strings.Repeat("x", 1<<16)))
			}
			if tc != "truncated" {
				must(t, mw.Close())
			}
			r := httptest.NewRequestWithContext(t.Context(), "POST", "/api/v1/attachments", &body)
			r.Header.Set("Content-Type", mw.FormDataContentType())
			f.serve(t, r, "owner", 400, "invalid_request")
			f.checkStorage(t, 0)
			if countFiles(t, temp) != 0 {
				t.Fatal("malformed request leaked a staging file")
			}
		})
	}
}

func TestAttachmentMembership(t *testing.T) {
	f := setup(t)
	upload := func() *http.Request {
		return multipartRequest(t, "x", []byte("content"), "kind", "file", "conversation_id", f.conversation.String())
	}
	f.serve(t, upload(), "other", 403, "forbidden")
	f.exec(t, "UPDATE users SET status='suspended' WHERE id=$1", f.member)
	f.serve(t, upload(), "member", 403, "forbidden")
	f.exec(t, "UPDATE users SET status='active' WHERE id=$1", f.member)
	f.checkStorage(t, 0)
	a := f.upload(t, upload())
	path := "/api/v1/attachments/" + a.ID.String()
	w := f.get(t, path, "member", "", 200, "")
	if w.Body.String() != "content" || w.Header().Get("Content-Disposition") != `attachment; filename="x"` {
		t.Fatal("member file download failed")
	}
	f.exec(t, "UPDATE conversations SET disbanded_at=now() WHERE id=$1", f.conversation)
	f.serve(t, upload(), "owner", 403, "forbidden")
	f.get(t, path, "member", "", 403, "forbidden")
	f.get(t, path, "owner", "", 200, "")
	f.checkStorage(t, 1)
}

type afterPutStore struct {
	ObjectStore
	after func()
}

func (s afterPutStore) Put(ctx context.Context, key string, r io.Reader, limit int64) (int64, string, error) {
	n, digest, err := s.ObjectStore.Put(ctx, key, r, limit)
	if err == nil {
		s.after()
	}
	return n, digest, err
}

func TestFailedInsertCleansPublishedObject(t *testing.T) {
	f := setup(t)
	local := f.service.objects
	f.service.objects = afterPutStore{local, func() {
		if countFiles(t, f.dir) != 1 {
			t.Fatal("expected one published object before insert")
		}
		f.exec(t, "DELETE FROM conversation_members WHERE conversation_id=$1 AND actor_id=$2", f.conversation, f.owner)
	}}
	req := multipartRequest(t, "x", []byte("data"), "kind", "file", "conversation_id", f.conversation.String())
	f.serve(t, req, "owner", 403, "forbidden")
	f.checkStorage(t, 0)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	f.service.objects = afterPutStore{local, cancel}
	f.serve(t, multipartRequest(t, "x", []byte("data"), "kind", "file").WithContext(ctx), "owner", 500, "internal_error")
	f.checkStorage(t, 0)

	f.service.objects = local
	f.exec(t, "ALTER TABLE attachments ADD CONSTRAINT reject_fixture CHECK (false)")
	w := f.serve(t, multipartRequest(t, "x", []byte("data"), "kind", "file"), "owner", 500, "internal_error")
	if strings.Contains(w.Body.String(), "reject_fixture") || strings.Contains(w.Body.String(), f.dir) {
		t.Fatal("internal error leaked database or filesystem details")
	}
	f.checkStorage(t, 0)
}

func TestSignatureAndExpiryBoundary(t *testing.T) {
	secret := strings.Repeat("s", 32)
	s := NewService(nil, config.Config{JWTSecret: secret})
	id := uuid.New()
	before := time.Now()
	u, err := url.Parse(s.SignURL(id, time.Minute))
	must(t, err)
	exp, err := strconv.ParseInt(u.Query().Get("exp"), 10, 64)
	must(t, err)
	if exp < before.Unix()+60 || exp > time.Now().Unix()+60 {
		t.Fatal("custom TTL ignored")
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, err = fmt.Fprintf(mac, "%s:%d", id.String(), exp)
	must(t, err)
	sig := u.Query().Get("sig")
	now := time.Unix(exp, 999999999)
	if sig != fmt.Sprintf("%x", mac.Sum(nil)) || !s.VerifySignature(id, exp, sig, now) {
		t.Fatal("wrong HMAC input or expiry second excluded")
	}
	if s.VerifySignature(id, exp, sig, now.Add(time.Nanosecond)) ||
		s.VerifySignature(uuid.New(), exp, sig, now) || s.VerifySignature(id, exp+1, sig, now) ||
		s.VerifySignature(id, exp, sig[:62], now) || s.VerifySignature(id, exp, strings.Repeat("z", 64), now) ||
		NewService(nil, config.Config{JWTSecret: strings.Repeat("x", 32)}).VerifySignature(id, exp, sig, now) {
		t.Fatal("invalid signature accepted")
	}
}

func TestCleanFilename(t *testing.T) {
	for raw, want := range map[string]string{
		"": "file", ".": "file", "..": "file", "/": "file", "\r\t\"'": "file",
		"../../notes.pdf": "notes.pdf", `C:\Windows\foo.txt`: "foo.txt",
		" 路径/备\x00注\r\n\"'\u202e.png ": "备注.png",
		strings.Repeat("文", 300):       strings.Repeat("文", 255),
	} {
		if got := cleanFilename(raw); got != want {
			t.Errorf("cleanFilename(%q)=%q, want %q", raw, got, want)
		}
	}
}

func TestLocalFSStore(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "uploads")
	s := NewLocalFSStore(dir)
	key := "ab/" + uuid.NewString() + ".png"
	for _, invalid := range []string{
		"", "../" + key, "/" + key, "ab/../" + key, "ab/../../outside", `ab\..\file`,
		"ab/" + strings.Repeat("-", 36), strings.ToUpper(key), key + "\x00", key + ".exe", key + "12345678",
	} {
		if _, _, err := s.Put(ctx, invalid, strings.NewReader("x"), 1); !errors.Is(err, errUnsafeKey) {
			t.Errorf("Put accepted %q: %v", invalid, err)
		}
		if _, _, err := s.Open(ctx, invalid); !errors.Is(err, errUnsafeKey) {
			t.Errorf("Open accepted %q: %v", invalid, err)
		}
		if err := s.Delete(ctx, invalid); !errors.Is(err, errUnsafeKey) {
			t.Errorf("Delete accepted %q: %v", invalid, err)
		}
	}
	n, digest, err := s.Put(ctx, key, strings.NewReader("abc"), 3)
	must(t, err)
	if n != 3 || digest != fmt.Sprintf("%x", sha256.Sum256([]byte("abc"))) {
		t.Fatalf("wrong Put result %d, %q", n, digest)
	}
	for path, mode := range map[string]fs.FileMode{dir: 0o700, filepath.Join(dir, "ab"): 0o700, filepath.Join(dir, key): 0o600} {
		info, err := os.Stat(path)
		must(t, err)
		if info.Mode().Perm() != mode {
			t.Fatalf("%s permissions are %o, want %o", path, info.Mode().Perm(), mode)
		}
	}
	tooBig := strings.NewReader("123456789")
	if _, _, err := s.Put(ctx, key, tooBig, 3); !errors.Is(err, ErrTooLarge) || tooBig.Len() != 5 {
		t.Fatalf("expected ErrTooLarge after reading limit+1, got %v, remaining %d", err, tooBig.Len())
	}
	failed := io.MultiReader(strings.NewReader("12"), iotest.ErrReader(io.ErrUnexpectedEOF))
	if _, _, err := s.Put(ctx, key, failed, 3); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("lost stream error: %v", err)
	}
	canceled, cancel := context.WithCancel(ctx)
	defer cancel()
	input := readerFunc(func(p []byte) (int, error) {
		cancel()
		return copy(p, "xxx"), io.EOF
	})
	if _, _, err := s.Put(canceled, key, input, 3); !errors.Is(err, context.Canceled) {
		t.Fatalf("published a canceled write: %v", err)
	}
	if _, _, err := s.Open(canceled, key); !errors.Is(err, context.Canceled) {
		t.Fatalf("Open ignored cancellation: %v", err)
	}
	if err := s.Delete(canceled, key); !errors.Is(err, context.Canceled) {
		t.Fatalf("Delete ignored cancellation: %v", err)
	}
	if countFiles(t, dir) != 1 {
		t.Fatal("temporary file leaked")
	}
	file, size, err := s.Open(ctx, key)
	must(t, err)
	data, err := io.ReadAll(file)
	must(t, err)
	must(t, file.Close())
	if size != 3 || string(data) != "abc" {
		t.Fatal("failed write damaged the previous object")
	}
	must(t, s.Delete(ctx, key))
	if _, _, err := s.Open(ctx, key); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("expected missing object: %v", err)
	}
	must(t, s.Delete(ctx, key))
}

type readerFunc func([]byte) (int, error)

func (fn readerFunc) Read(p []byte) (int, error) { return fn(p) }

func TestLocalFSShardSwapDuringWrite(t *testing.T) {
	dir, outside := t.TempDir(), t.TempDir()
	s := NewLocalFSStore(dir)
	name := uuid.NewString()
	shard := filepath.Join(dir, "ab")
	moved := filepath.Join(dir, "old")
	input := readerFunc(func(p []byte) (int, error) {
		// Put has already created its temp file. Replace the shard pathname
		// before rename and check that both operations use the same directory.
		must(t, os.Rename(shard, moved))
		must(t, os.Symlink(outside, shard))
		return copy(p, "abc"), io.EOF
	})
	_, _, err := s.Put(t.Context(), "ab/"+name, input, 3)
	must(t, err)
	stored, err := os.ReadFile(filepath.Join(moved, name))
	must(t, err)
	if string(stored) != "abc" || countFiles(t, outside) != 0 || countFiles(t, moved) != 1 {
		t.Fatal("atomic rename followed the substituted shard")
	}
}

func TestLocalFSRejectsSymlinks(t *testing.T) {
	ctx := t.Context()
	name := uuid.NewString()
	key := "ab/" + name
	for _, component := range []string{"root", "shard", "object"} {
		t.Run(component, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "objects")
			outside := t.TempDir()
			link, target := dir, outside
			switch component {
			case "root":
				outside = filepath.Join(outside, "ab")
				must(t, os.Mkdir(outside, 0o700))
			case "shard":
				link = filepath.Join(dir, "ab")
			case "object":
				link = filepath.Join(dir, key)
				target = filepath.Join(outside, name)
			}
			must(t, os.MkdirAll(filepath.Dir(link), 0o700))
			victim := filepath.Join(outside, name)
			must(t, os.WriteFile(victim, []byte("safe"), 0o600))
			must(t, os.Symlink(target, link))
			s := NewLocalFSStore(dir)
			if _, _, err := s.Open(ctx, key); err == nil {
				t.Fatal("opened symlink")
			}
			if _, _, err := s.Put(ctx, key, strings.NewReader("bad"), 3); err == nil {
				t.Fatal("wrote through symlink")
			}
			if err := s.Delete(ctx, key); err == nil {
				t.Fatal("deleted through symlink")
			}
			data, err := os.ReadFile(victim)
			must(t, err)
			if string(data) != "safe" || countFiles(t, outside) != 1 {
				t.Fatal("escaped storage directory")
			}
		})
	}
}

func TestLocalFSConcurrentPublication(t *testing.T) {
	dir := t.TempDir()
	s := NewLocalFSStore(dir)
	key := "01/" + uuid.NewString()
	const size = 96 << 10
	var group sync.WaitGroup
	for i := range 12 {
		group.Go(func() {
			body := bytes.Repeat([]byte{byte(i)}, size)
			if _, _, err := s.Put(t.Context(), key, bytes.NewReader(body), size); err != nil {
				t.Errorf("publish: %v", err)
				return
			}
			file, n, err := s.Open(t.Context(), key)
			if err != nil {
				t.Errorf("open: %v", err)
				return
			}
			data, err := io.ReadAll(file)
			if err := errors.Join(err, file.Close()); err != nil || n != size || len(data) != size ||
				!bytes.Equal(data, bytes.Repeat(data[:1], size)) {
				t.Errorf("saw a partial or mixed object: %d bytes, %v", len(data), err)
			}
		})
	}
	group.Wait()
	if countFiles(t, dir) != 1 {
		t.Fatal("concurrent publication leaked temporary objects")
	}
}
