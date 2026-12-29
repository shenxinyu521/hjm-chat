// Package httpapi implements the v1 REST transport and gateway routing.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type Pinger interface {
	Ping(context.Context) error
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
