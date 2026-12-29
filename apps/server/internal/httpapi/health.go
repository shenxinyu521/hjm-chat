// Package httpapi contains the Stage 0 HTTP transport.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type Pinger interface {
	Ping(context.Context) error
}

func NewRouter(db Pinger, allowedOrigins []string) http.Handler {
	router := chi.NewRouter()
	router.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Add("Vary", "Origin")
			if origin := r.Header.Get("Origin"); origin != "" && slices.Contains(allowedOrigins, origin) {
				w.Header().Set("Access-Control-Allow-Origin", origin)
			}
			next.ServeHTTP(w, r)
		})
	})
	router.NotFound(func(w http.ResponseWriter, r *http.Request) {
		writeFailure(w, r, http.StatusNotFound, "not_found", "Route not found")
	})
	router.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		writeFailure(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
	})
	router.Get("/api/v1/healthz", Health(db))
	return router
}

func Health(db Pinger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := db.Ping(ctx); err != nil {
			slog.WarnContext(ctx, "database health check failed", "error", err)
			writeFailure(w, r, http.StatusServiceUnavailable, "db_unavailable", "Database unavailable")
			return
		}
		if err := protocol.WriteJSON(w, http.StatusOK, protocol.HealthResponse{Status: "ok", DB: "ok"}); err != nil {
			slog.ErrorContext(ctx, "write health response", "error", err)
		}
	}
}

func writeFailure(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	if err := protocol.WriteError(w, status, code, message, nil); err != nil {
		slog.ErrorContext(r.Context(), "write API error", "error", err)
	}
}
