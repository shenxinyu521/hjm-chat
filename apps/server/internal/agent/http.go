package agent

import (
	"context"
	jsonv2 "encoding/json/v2"
	"io"
	"log/slog"
	"net"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type HTTPHandler struct{ service *Service }

func NewHTTPHandler(service *Service) *HTTPHandler { return &HTTPHandler{service} }

func readBody(r *http.Request, target any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxFrameBytes+1))
	if err != nil || len(body) > maxFrameBytes {
		return errInvalid
	}
	if err := jsonv2.Unmarshal(body, target, jsonv2.RejectUnknownMembers(true)); err != nil {
		return errInvalid
	}
	if obj, ok := object(body); !ok || !validWireFields(obj) {
		return errInvalid
	}
	return nil
}

func remoteIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func writeFailure(w http.ResponseWriter, r *http.Request, err error) {
	e := clientError(r.Context(), err)
	if err := protocol.WriteError(w, e.Status, e.Code, e.Message, e.Details); err != nil {
		slog.WarnContext(r.Context(), "write Agent API error", "error", err)
	}
}

func (h *HTTPHandler) MountRoutes(
	r chi.Router,
	requireAuth func(http.Handler) http.Handler,
	userIDFromCtx func(context.Context) (uuid.UUID, bool),
) {
	type endpoint func(*http.Request, uuid.UUID, uuid.UUID) (any, error)
	handle := func(status int, action endpoint) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			userID, ok := userIDFromCtx(r.Context())
			if !ok || userID == uuid.Nil {
				writeFailure(w, r, failure(http.StatusUnauthorized, "unauthorized", "Authentication required"))
				return
			}
			var id uuid.UUID
			if raw := chi.URLParam(r, "id"); raw != "" {
				var err error
				if id, err = uuid.Parse(raw); err != nil || len(raw) != 36 || id == uuid.Nil {
					writeFailure(w, r, errInvalid)
					return
				}
			}
			result, err := action(r, userID, id)
			if err != nil {
				writeFailure(w, r, err)
				return
			}
			if err := protocol.WriteJSON(w, status, result); err != nil {
				slog.WarnContext(r.Context(), "write Agent API response", "error", err)
			}
		}
	}

	auth := r.With(requireAuth)
	auth.Get("/api/v1/agents", handle(http.StatusOK, func(r *http.Request, userID, _ uuid.UUID) (any, error) {
		agents, err := h.service.ListAgents(r.Context(), userID)
		return protocol.ListAgentsResponse{Agents: agents}, err
	}))
	auth.Post("/api/v1/agents", handle(http.StatusCreated, func(r *http.Request, userID, _ uuid.UUID) (any, error) {
		var req protocol.CreateAgentRequest
		if err := readBody(r, &req); err != nil {
			return nil, err
		}
		return h.service.CreateAgent(r.Context(), userID, req)
	}))
	auth.Patch("/api/v1/agents/{id}", handle(http.StatusOK, func(r *http.Request, userID, id uuid.UUID) (any, error) {
		var req protocol.UpdateAgentRequest
		if err := readBody(r, &req); err != nil {
			return nil, err
		}
		a, err := h.service.UpdateAgent(r.Context(), userID, id, req)
		return protocol.AgentResponse{Agent: a}, err
	}))
	auth.Delete("/api/v1/agents/{id}", handle(http.StatusOK, func(r *http.Request, userID, id uuid.UUID) (any, error) {
		err := h.service.DeleteAgent(r.Context(), userID, id, remoteIP(r))
		return protocol.AckResponse{Ok: err == nil}, err
	}))
	auth.Post("/api/v1/agents/{id}/rotate-token", handle(http.StatusOK, func(r *http.Request, userID, id uuid.UUID) (any, error) {
		return h.service.RotateToken(r.Context(), userID, id, remoteIP(r))
	}))
	auth.Post("/api/v1/approvals/{id}/decide", handle(http.StatusOK, func(r *http.Request, userID, id uuid.UUID) (any, error) {
		var req protocol.DecideApprovalRequest
		if err := readBody(r, &req); err != nil {
			return nil, err
		}
		a, err := h.service.DecideApproval(r.Context(), userID, id, req.Decision, remoteIP(r))
		return protocol.ApprovalResponse{Approval: a}, err
	}))
}
