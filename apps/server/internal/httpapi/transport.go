package httpapi

import (
	jsonv2 "encoding/json/v2"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/httpapi/wire"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	detail := service.ErrorDetail(r.Context(), err)
	status := http.StatusInternalServerError
	switch detail.Code {
	case "invalid_request":
		status = http.StatusBadRequest
	case "unauthorized", "invalid_credentials":
		status = http.StatusUnauthorized
		w.Header().Set("WWW-Authenticate", "Bearer")
	case "forbidden", "suspended", "invalid_invite", "blocked":
		status = http.StatusForbidden
	case "not_found":
		status = http.StatusNotFound
	case "conflict", "last_owner", "conversation_disbanded", "recall_window_expired":
		status = http.StatusConflict
	case "timeout":
		status = http.StatusGatewayTimeout
	}
	writeFailure(w, r, status, detail.Code, detail.Message)
}

type request struct {
	*http.Request
	user                  protocol.User
	sessionID             uuid.UUID
	id, userID, messageID uuid.UUID
}

func ack(err error) (any, error) {
	return protocol.AckResponse{Ok: err == nil}, err
}

func (r request) admin() service.AdminActor {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	return service.AdminActor{ID: r.user.ID, IP: ip}
}

func parseID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil || len(raw) != 36 || id == uuid.Nil {
		return uuid.Nil, service.ErrInvalid
	}
	return id, nil
}

func endpoint(status int, fn func(request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		req := request{Request: r}
		req.user, _ = userFromContext(r.Context()) // Optional on public Auth endpoints.
		req.sessionID, _ = SessionIDFromContext(r.Context())
		for _, param := range []struct {
			name string
			dst  *uuid.UUID
		}{
			{"id", &req.id}, {"userId", &req.userID}, {"messageId", &req.messageID},
		} {
			if raw := chi.URLParam(r, param.name); raw != "" {
				id, err := parseID(raw)
				if err != nil {
					writeError(w, r, err)
					return
				}
				*param.dst = id
			}
		}
		result, err := fn(req)
		if err != nil {
			writeError(w, r, err)
			return
		}
		if err := protocol.WriteJSON(w, status, result); err != nil {
			slog.ErrorContext(r.Context(), "write REST response", "error", err)
		}
	}
}

func body[T any](status int, fn func(request, T) (any, error)) http.HandlerFunc {
	return endpoint(status, func(r request) (any, error) {
		raw, err := io.ReadAll(io.LimitReader(r.Body, wire.MaxBytes+1))
		var in T
		if err != nil || len(raw) > wire.MaxBytes || !wire.DecodeBody(raw, &in) {
			return nil, service.ErrInvalid
		}
		return fn(r, in)
	})
}

// Map each query parameter to exactly one field in the generated query DTO.
// Numeric fields are URL strings; reject duplicates and undeclared keys.
func query[T any](fn func(request, T) (any, error)) http.HandlerFunc {
	return endpoint(http.StatusOK, func(r request) (any, error) {
		values, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return nil, service.ErrInvalid
		}
		flat := make(map[string]string, len(values))
		for key, v := range values {
			if len(v) != 1 || v[0] == "" || (key == "actor_id" && len(v[0]) != 36) {
				return nil, service.ErrInvalid
			}
			flat[key] = v[0]
		}
		raw, err := jsonv2.Marshal(flat)
		if err != nil {
			return nil, service.ErrInvalid
		}
		var in T
		if err := jsonv2.Unmarshal(raw, &in, jsonv2.StringifyNumbers(true), jsonv2.RejectUnknownMembers(true)); err != nil {
			return nil, service.ErrInvalid
		}
		return fn(r, in)
	})
}
