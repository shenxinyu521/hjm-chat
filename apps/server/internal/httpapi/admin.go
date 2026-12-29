package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func mountAdmin(r chi.Router, opts RouterOptions) {
	s := opts.Services
	r.Get("/api/v1/admin/overview", endpoint(http.StatusOK, func(r request) (any, error) {
		return s.Overview(r.Context(), r.admin(), opts.ClientWS.OnlineConnectionCount())
	}))
	r.Get("/api/v1/admin/users", query(func(r request, q protocol.AdminListUsersQuery) (any, error) {
		return s.AdminUsers(r.Context(), r.admin(), q)
	}))
	r.Patch("/api/v1/admin/users/{id}/chat-no", body(http.StatusOK, func(r request, in protocol.AssignUserChatNoRequest) (any, error) {
		u, err := s.AssignUserChatNo(r.Context(), r.admin(), r.id, in.ChatNo)
		return protocol.UserResponse{User: u}, err
	}))
	r.Patch("/api/v1/admin/users/{id}/status", body(http.StatusOK, func(r request, in protocol.UpdateUserStatusRequest) (any, error) {
		u, err := s.SetUserStatus(r.Context(), r.admin(), r.id, in.Status)
		if err == nil && u.Status == protocol.UserStatusSuspended {
			opts.ClientWS.DisconnectUser(u.ID)
		}
		return protocol.UserResponse{User: u}, err
	}))
	r.Get("/api/v1/admin/invites", query(func(r request, q protocol.AdminListInvitesQuery) (any, error) {
		return s.AdminInvites(r.Context(), r.admin(), q)
	}))
	r.Post("/api/v1/admin/invites", body(http.StatusCreated, func(r request, in protocol.CreateInviteRequest) (any, error) {
		invite, err := s.CreateInvite(r.Context(), r.admin(), in)
		return protocol.InviteResponse{Invite: invite}, err
	}))
	r.Get("/api/v1/admin/agents", query(func(r request, q protocol.AdminListAgentsQuery) (any, error) {
		return s.AdminAgents(r.Context(), r.admin(), q)
	}))
	r.Post("/api/v1/admin/agents/{id}/revoke", endpoint(http.StatusOK, func(r request) (any, error) {
		agent, err := s.RevokeAgent(r.Context(), r.admin(), r.id)
		return protocol.AgentResponse{Agent: agent}, err
	}))
	r.Get("/api/v1/admin/audit-logs", query(func(r request, q protocol.AdminListAuditLogsQuery) (any, error) {
		return s.AuditLogs(r.Context(), r.admin(), q)
	}))
	r.Get("/api/v1/admin/settings", endpoint(http.StatusOK, func(r request) (any, error) {
		settings, err := s.Settings(r.Context(), r.admin())
		return protocol.SettingsResponse{Settings: settings}, err
	}))
	r.Patch("/api/v1/admin/settings", body(http.StatusOK, func(r request, in protocol.UpdateSettingsRequest) (any, error) {
		settings, err := s.UpdateSettings(r.Context(), r.admin(), in)
		return protocol.SettingsResponse{Settings: settings}, err
	}))
}
