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

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

type pingFunc func(context.Context) error

func (f pingFunc) Ping(ctx context.Context) error { return f(ctx) }

func healthRouter(t *testing.T, db Pinger) http.Handler {
	t.Helper()
	events := bus.NewMemoryBus()
	t.Cleanup(func() {
		if err := events.Close(); err != nil {
			t.Error(err)
		}
	})
	services := service.New(nil, config.Config{}, events, service.Hooks{})
	origins := []string{"tauri://localhost"}
	client := ws.NewClient(services, origins)
	t.Cleanup(client.Close)
	return NewRouter(RouterOptions{DB: db, AllowedOrigins: origins, Services: services, ClientWS: client})
}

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
			handler := healthRouter(t, pingFunc(func(ctx context.Context) error {
				calls++
				if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Second {
					t.Error("missing bounded database ping")
				}
				return tc.pingError
			}))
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

func TestProtectedRoutesRequireAuthentication(t *testing.T) {
	handler := healthRouter(t, pingFunc(func(context.Context) error {
		t.Fatal("unexpected ping")
		return nil
	}))
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"POST", "/api/v1/healthz", 405},
		{"GET", "/api/v1/auth/me", 401},
		{"GET", "/api/v1/admin/overview", 401},
		{"GET", "/api/v1/friends", 401},
		{"GET", "/api/v1/conversations", 401},
		{"POST", "/api/v1/conversations/group", 401},
		{"GET", "/api/v1/agents", 404},
		{"GET", "/ws/agent", 404},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.status || !strings.Contains(w.Body.String(), `"error"`) {
			t.Fatalf("unexpected route %s %s: %d %s", tc.method, tc.path, w.Code, w.Body)
		}
	}
}

func TestPreflightAndStrictInputs(t *testing.T) {
	handler := healthRouter(t, pingFunc(func(context.Context) error {
		t.Fatal("unexpected ping")
		return nil
	}))
	for _, origin := range []string{"tauri://localhost", "https://untrusted.invalid"} {
		req := httptest.NewRequest(http.MethodOptions, "/api/v1/admin/settings", nil)
		req.Header.Set("Origin", origin)
		req.Header.Set("Access-Control-Request-Method", "PATCH")
		req.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if origin == "tauri://localhost" {
			if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != origin ||
				w.Header().Get("Access-Control-Allow-Methods") != "GET, POST, PUT, PATCH, DELETE, OPTIONS" ||
				w.Header().Get("Access-Control-Allow-Headers") != "Authorization, Content-Type" {
				t.Fatalf("preflight: %d %v", w.Code, w.Header())
			}
		} else if w.Code != http.StatusForbidden || w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("untrusted preflight allowed")
		}
	}
	for _, raw := range []string{
		`null`, `{}`, `{}{}`, `{"identifier":"user","password":"test","role":"owner"}`,
		`{"identifier":"user","identifier":"other","password":"test"}`,
		`{"identifier":"user","password":"test","device_name":null}`,
		`{"identifier":"user","Password":"test"}`, strings.Repeat(" ", 1<<20) + `{}`,
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/auth/login", strings.NewReader(raw)))
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"invalid_request"`) {
			t.Fatalf("unexpected input response: %d %s", w.Code, w.Body)
		}
	}
	for _, header := range []string{"Basic abc", "Bearer", "Bearer abc def", "Bearer invalid"} {
		req := httptest.NewRequest("GET", "/api/v1/auth/me", nil)
		req.Header.Set("Authorization", header)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 401 || w.Header().Get("WWW-Authenticate") != "Bearer" {
			t.Fatalf("bad auth response: %d", w.Code)
		}
	}
}
