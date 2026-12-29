package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

type pingFunc func(context.Context) error

func (f pingFunc) Ping(ctx context.Context) error { return f(ctx) }

func TestHealth(t *testing.T) {
	for _, tc := range []struct {
		name      string
		pingError error
		status    int
		body      string
	}{
		{"healthy", nil, http.StatusOK, `{"status":"ok","db":"ok"}`},
		{"unavailable", errors.New("internal diagnostic"), http.StatusServiceUnavailable,
			`{"error":{"code":"db_unavailable","message":"Database unavailable"}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			handler := NewRouter(pingFunc(func(ctx context.Context) error {
				calls++
				if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Second {
					t.Error("missing bounded database ping")
				}
				return tc.pingError
			}), []string{"tauri://localhost"})
			for _, origin := range []string{"tauri://localhost", "https://untrusted.invalid"} {
				req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/healthz", nil)
				req.Header.Set("Origin", origin)
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, req)
				if w.Code != tc.status || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") ||
					w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("HTTP response %d: %v", w.Code, w.Header())
				}
				allowed := w.Header().Get("Access-Control-Allow-Origin")
				if (origin == "tauri://localhost" && allowed != origin) || (origin != "tauri://localhost" && allowed != "") {
					t.Fatalf("CORS %q returned for %q", allowed, origin)
				}
				var got, want any
				if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal([]byte(tc.body), &want); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("unexpected response: %s", w.Body)
				}
			}
			if calls != 2 {
				t.Fatalf("got %d pings for two requests", calls)
			}
		})
	}
}

func TestStageZeroRoutesOnlyHealth(t *testing.T) {
	handler := NewRouter(pingFunc(func(context.Context) error {
		t.Fatal("unexpected ping")
		return nil
	}), nil)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"POST", "/api/v1/healthz", 405},
		{"GET", "/api/v1/auth/me", 404},
		{"GET", "/api/v1/admin/overview", 404},
		{"GET", "/ws/agent", 404},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.status || !strings.Contains(w.Body.String(), `"error"`) {
			t.Fatalf("unexpected route %s %s: %d %s", tc.method, tc.path, w.Code, w.Body)
		}
	}
}
