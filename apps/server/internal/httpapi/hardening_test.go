package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

func checkSecurityHeaders(t *testing.T, h http.Header) {
	t.Helper()
	for key, want := range map[string]string{
		"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
	} {
		if got := h.Get(key); got != want {
			t.Errorf("%s: got %q, want %q", key, got, want)
		}
	}
	if h.Get("X-Request-ID") == "" {
		t.Error("missing request ID")
	}
}

func TestRequestIDAndSecurityHeaders(t *testing.T) {
	var seen string
	router := healthRouter(t, pingFunc(func(ctx context.Context) error {
		seen = RequestIDFromContext(ctx)
		return nil
	}))
	generated := make(map[string]bool)
	for _, tc := range []struct {
		headers []string
		want    string
	}{
		{[]string{"A"}, "A"}, {[]string{"a.0_Z-9"}, "a.0_Z-9"},
		{[]string{strings.Repeat("x", 64)}, strings.Repeat("x", 64)},
		{nil, ""}, {[]string{""}, ""}, {[]string{"a b"}, ""}, {[]string{"a/b"}, ""},
		{[]string{"a\r\nb"}, ""}, {[]string{"中文"}, ""}, {[]string{"one", "two"}, ""},
		{[]string{strings.Repeat("x", 65)}, ""},
	} {
		r := httptest.NewRequest("GET", "/api/v1/healthz", nil)
		for _, header := range tc.headers {
			r.Header.Add("X-Request-ID", header)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		checkSecurityHeaders(t, w.Header())
		id := w.Header().Get("X-Request-ID")
		if w.Code != 200 || id != seen {
			t.Fatalf("inconsistent request ID: header %q, context %q, status %d", id, seen, w.Code)
		}
		if tc.want != "" {
			if id != tc.want {
				t.Errorf("valid request ID replaced: %q", tc.want)
			}
		} else {
			u, err := uuid.Parse(id)
			if err != nil || u == uuid.Nil || u.String() != id || generated[id] {
				t.Errorf("expected a fresh UUID for %q, got %q", tc.headers, id)
			}
			generated[id] = true
		}
	}
	for _, tc := range []struct{ method, path string }{
		{"OPTIONS", "/api/v1/auth/login"}, {"POST", "/api/v1/healthz"},
		{"GET", "/api/v1/auth/me"}, {"GET", "/unknown"},
	} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		checkSecurityHeaders(t, w.Header())
	}
}

func TestPanicRecoveryAndRedactedAccessLog(t *testing.T) {
	var out bytes.Buffer
	old := slog.Default()
	writer, flags := log.Writer(), log.Flags()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&out, nil)))
	t.Cleanup(func() {
		slog.SetDefault(old)
		log.SetOutput(writer)
		log.SetFlags(flags)
	})
	router := healthRouter(t, pingFunc(func(context.Context) error {
		panic("private-panic")
	}))
	r := httptest.NewRequest("GET", "/api/v1/healthz?token=private-token&q=private-search", strings.NewReader("private-body"))
	r.Header.Set("Authorization", "Bearer private-credential")
	r.Header.Set("X-Request-ID", "trace.1")
	r.Header.Set("X-Forwarded-For", "192.0.2.88")
	r.RemoteAddr = "192.0.2.7:23456"
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	checkSecurityHeaders(t, w.Header())
	const want = "{\"error\":{\"code\":\"internal_error\",\"message\":\"Internal server error\"}}"
	if w.Code != 500 || strings.TrimSpace(w.Body.String()) != want || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("unexpected panic response: %d %s", w.Code, w.Body)
	}
	if strings.Contains(out.String(), "private-") || strings.Contains(out.String(), "Authorization") || strings.Contains(out.String(), "?token=") {
		t.Fatal("sensitive data in access or panic log")
	}
	var access, recovered bool
	for line := range strings.Lines(out.String()) {
		var record map[string]any
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatal(err)
		}
		if record["request_id"] != "trace.1" || record["method"] != "GET" || record["path"] != "/api/v1/healthz" {
			t.Fatalf("missing request metadata: %v", record)
		}
		switch record["level"] {
		case "ERROR":
			recovered = true
		case "INFO":
			duration, ok := record["duration_ms"].(float64)
			if !ok || duration < 0 || record["client_ip"] != "192.0.2.7" || record["status"] != float64(500) {
				t.Fatalf("incomplete access log: %v", record)
			}
			access = true
		}
	}
	if !recovered || !access {
		t.Fatalf("missing recovery or access record: %s", out.String())
	}
	out.Reset()
	AccessLog(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusSwitchingProtocols)
	})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/ws/client?token=private-token", nil))
	if out.Len() != 0 {
		t.Fatal("logged successful WebSocket upgrade")
	}
}

func TestPanicAfterCommitPreservesResponse(t *testing.T) {
	for _, tc := range []struct {
		name  string
		write func(http.ResponseWriter)
		code  int
		body  string
	}{
		{"header", func(w http.ResponseWriter) { w.WriteHeader(202) }, 202, ""},
		{"body", func(w http.ResponseWriter) {
			if _, err := io.WriteString(w, "partial"); err != nil {
				t.Error(err)
			}
		}, 200, "partial"},
		{"flush", func(w http.ResponseWriter) { w.(http.Flusher).Flush() }, 200, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			Recoverer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				tc.write(w)
				panic("after commit")
			})).ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
			if w.Code != tc.code || w.Body.String() != tc.body {
				t.Errorf("overwrote committed response: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestClientIPTrustBoundary(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("2001:db8::/32")}
	for _, tc := range []struct {
		peer      string
		forwarded []string
		want      string
	}{
		{"192.0.2.3:123", []string{"198.51.100.1"}, "192.0.2.3"},
		{"10.0.0.1:123", nil, "10.0.0.1"},
		{"10.0.0.1", []string{"192.0.2.77, 198.51.100.3, 10.1.1.2"}, "198.51.100.3"},
		{"[2001:db8::1]:443", []string{"198.51.100.9, 2001:db9::3", "10.1.1.1, 2001:db8::2"}, "2001:db9::3"},
		{"[::ffff:10.1.2.3]:443", []string{"::ffff:198.51.100.5, 10.0.0.2"}, "198.51.100.5"},
		{"10.0.0.1:80", []string{"198.51.100.9, invalid, 10.1.1.2"}, "10.0.0.1"},
		{"10.0.0.1:80", []string{"198.51.100.9,"}, "10.0.0.1"},
		{"10.0.0.1:80", []string{"10.1.1.1, 10.1.1.2"}, "10.0.0.1"},
		{"2001:db9::1", []string{"198.51.100.1"}, "2001:db9::1"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = tc.peer
		for _, h := range tc.forwarded {
			r.Header.Add("X-Forwarded-For", h)
		}
		if got := clientIP(r, trusted); got != tc.want {
			t.Errorf("peer %s chain %v: got %s, want %s", tc.peer, tc.forwarded, got, tc.want)
		}
	}
}

func TestAuthenticationRateLimit(t *testing.T) {
	for _, trusted := range []bool{false, true} {
		opts := RouterOptions{RateLimitRPM: 3, Services: &service.Services{}}
		if trusted {
			opts.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
		}
		router := NewRouter(opts)
		call := func(method, path, peer, forwarded string, want int) {
			t.Helper()
			r := httptest.NewRequest(method, "/api/v1/auth/"+path, nil)
			r.RemoteAddr = peer
			r.Header.Set("X-Forwarded-For", forwarded)
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			if w.Code != want {
				t.Fatalf("%s %s trust=%v: got %d, want %d", method, path, trusted, w.Code, want)
			}
			if want != 429 {
				if w.Header().Get("Retry-After") != "" {
					t.Error("unexpected retry header")
				}
				return
			}
			checkSecurityHeaders(t, w.Header())
			retry, err := strconv.Atoi(w.Header().Get("Retry-After"))
			var failure protocol.APIError
			if err != nil || retry < 1 || retry > 20 || json.Unmarshal(w.Body.Bytes(), &failure) != nil ||
				failure.Error.Code != "rate_limited" || failure.Error.Message != "Too many requests, please try again later" ||
				!strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("unexpected 429: %v, %s", w.Header(), w.Body)
			}
		}
		// Invalid bodies still consume the shared bucket before authentication.
		for i, path := range []string{"login", "register", "refresh", "login", "register", "refresh"} {
			want := 400
			if i >= 3 {
				want = 429
			}
			call("POST", path, "10.0.0.1:"+strconv.Itoa(3000+i), "192.0.2."+strconv.Itoa(i)+", 198.51.100.1, 10.0.0.2", want)
		}
		want := 429
		if trusted {
			want = 400
		}
		call("POST", "login", "10.0.0.1:80", "198.51.100.2, 10.0.0.2", want)
		call("POST", "login", "192.0.2.5:80", "198.51.100.1", 400)
		call("POST", "logout", "10.0.0.1:80", "198.51.100.1", 400)
		call("GET", "login", "10.0.0.1:80", "198.51.100.1", 405)
		call("OPTIONS", "refresh", "10.0.0.1:80", "198.51.100.1", 204)
		call("GET", "me", "10.0.0.1:80", "198.51.100.1", 401)
	}
}

func TestRateLimiterRefillCleanupAndConcurrency(t *testing.T) {
	now := time.Unix(0, 0)
	clock := func() time.Time { return now }
	for rpm, burst := range map[int]int{1: 1, 3: 3, 9: 5, 60: 20, 10000: 3333} {
		l := NewRateLimiter(rpm, clock)
		for range burst {
			if ok, retry := l.Allow("a"); !ok || retry != 0 {
				t.Fatalf("early rejection at %d RPM", rpm)
			}
		}
		if ok, retry := l.Allow("a"); ok || retry != (60+rpm-1)/rpm {
			t.Fatalf("unexpected retry at %d RPM: %v, %d", rpm, ok, retry)
		}
	}
	l := NewRateLimiter(3, clock)
	for range 3 {
		l.Allow("a")
	}
	now = now.Add(19*time.Second + 999*time.Millisecond)
	if ok, retry := l.Allow("a"); ok || retry != 1 {
		t.Fatal("fractional token granted early")
	}
	now = now.Add(time.Millisecond)
	if ok, retry := l.Allow("a"); !ok || retry != 0 {
		t.Fatal("lost fractional refill")
	}
	if ok, retry := l.Allow("a"); ok || retry != 20 {
		t.Fatal("granted more than one token")
	}
	now = now.Add(30 * time.Second)
	l.Allow("active")
	now = now.Add(30 * time.Second)
	l.Allow("other")
	if _, ok := l.buckets["a"]; ok || len(l.buckets) != 2 {
		t.Fatalf("wrong idle bucket eviction: %v", l.buckets)
	}
	disabled := NewRateLimiter(0, nil)
	for range 100 {
		if ok, _ := disabled.Allow("a"); !ok {
			t.Fatal("disabled limiter rejected a request")
		}
	}
	concurrent := NewRateLimiter(60, clock)
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for range 200 {
		wg.Go(func() {
			if ok, _ := concurrent.Allow("one"); ok {
				accepted.Add(1)
			}
		})
	}
	wg.Wait()
	if accepted.Load() != 20 {
		t.Fatalf("concurrent burst = %d", accepted.Load())
	}
}

func TestAdminAuditUsesTrustedClientIP(t *testing.T) {
	api := newAPI(t, func(opts *RouterOptions) {
		opts.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("10.0.0.0/8")}
	})
	owner := api.register("auditowner")
	r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, api.server.URL+"/api/v1/admin/overview", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+owner.AccessToken)
	r.Header.Set("X-Forwarded-For", "192.0.2.8, 198.51.100.7, 10.2.3.4")
	res, err := api.server.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := res.Body.Close(); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 200 {
		t.Fatalf("overview status = %d", res.StatusCode)
	}
	var logs protocol.AdminListAuditLogsResponse
	api.call("GET", "/admin/audit-logs?action=admin.overview.read", owner.AccessToken, nil, 200, &logs)
	if len(logs.Logs) != 1 || logs.Logs[0].IPAddress != "198.51.100.7" {
		t.Fatalf("wrong audit IP: %+v", logs)
	}
}

func TestAdminOriginRequestIDAndRetryHeaders(t *testing.T) {
	const origin = "http://localhost:1421"
	router := NewRouter(RouterOptions{
		AllowedOrigins: []string{origin},
		Services:       &service.Services{},
		RateLimitRPM:   1,
	})
	r := httptest.NewRequest("OPTIONS", "/api/v1/auth/login", nil)
	r.Header.Set("Origin", origin)
	r.Header.Set("Access-Control-Request-Method", "POST")
	r.Header.Set("Access-Control-Request-Headers", "content-type, x-request-id, x-untrusted")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin ||
		w.Header().Get("Access-Control-Allow-Headers") != "Authorization, Content-Type, X-Request-ID" {
		t.Fatalf("admin preflight: %d %v", w.Code, w.Header())
	}
	for _, status := range []int{400, 429} {
		r = httptest.NewRequest("POST", "/api/v1/auth/login", nil)
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Request-ID", "admin.1")
		w = httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("X-Request-ID") != "admin.1" ||
			w.Header().Get("Access-Control-Expose-Headers") != "X-Request-ID, Retry-After" {
			t.Fatalf("admin error response: %d %v", w.Code, w.Header())
		}
	}
}
