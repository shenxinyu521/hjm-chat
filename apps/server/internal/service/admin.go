package service

import (
	"context"
	"crypto/rand"
	"math"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

type AdminActor = store.AdminActor

var chatNoPattern = regexp.MustCompile(`^[1-9][0-9]{4,11}$`)

func (s *Services) AssignUserChatNo(ctx context.Context, actor AdminActor, id uuid.UUID, no string) (protocol.User, error) {
	if !chatNoPattern.MatchString(no) {
		return protocol.User{}, ErrInvalid
	}
	return s.store.AssignUserChatNo(ctx, actor, id, no)
}

func (s *Services) Overview(ctx context.Context, actor AdminActor, connections int64) (protocol.AdminOverviewResponse, error) {
	out, err := s.store.Overview(ctx, actor)
	if err != nil {
		return out, err
	}
	out.OnlineConnections = connections
	out.OnlineAgents = int64(len(s.OnlineAgentIDs()))
	return out, nil
}

func validStatus(status protocol.UserStatus) bool {
	return status == protocol.UserStatusActive || status == protocol.UserStatusSuspended
}

func (s *Services) AdminUsers(ctx context.Context, actor AdminActor, q protocol.AdminListUsersQuery) (protocol.AdminListUsersResponse, error) {
	if !validPage(q.Limit, q.Offset) || q.Status != nil && !validStatus(*q.Status) || q.Q != nil && strings.TrimSpace(*q.Q) == "" {
		return protocol.AdminListUsersResponse{}, ErrInvalid
	}
	return s.store.AdminUsers(ctx, actor, q)
}

func (s *Services) AdminInvites(ctx context.Context, actor AdminActor, q protocol.AdminListInvitesQuery) (protocol.AdminListInvitesResponse, error) {
	if !validPage(q.Limit, q.Offset) {
		return protocol.AdminListInvitesResponse{}, ErrInvalid
	}
	return s.store.AdminInvites(ctx, actor, q)
}

func (s *Services) AdminAgents(ctx context.Context, actor AdminActor, q protocol.AdminListAgentsQuery) (protocol.AdminListAgentsResponse, error) {
	if !validPage(q.Limit, q.Offset) {
		return protocol.AdminListAgentsResponse{}, ErrInvalid
	}
	if q.Status != nil {
		switch *q.Status {
		case protocol.AgentStatusActive, protocol.AgentStatusDisabled, protocol.AgentStatusRevoked:
		default:
			return protocol.AdminListAgentsResponse{}, ErrInvalid
		}
	}
	return s.store.AdminAgents(ctx, actor, q)
}

func (s *Services) AuditLogs(ctx context.Context, actor AdminActor, q protocol.AdminListAuditLogsQuery) (protocol.AdminListAuditLogsResponse, error) {
	if !validPage(q.Limit, q.Offset) || q.Action != nil && strings.TrimSpace(*q.Action) == "" {
		return protocol.AdminListAuditLogsResponse{}, ErrInvalid
	}
	return s.store.AuditLogs(ctx, actor, q)
}

func (s *Services) SetUserStatus(ctx context.Context, actor AdminActor, id uuid.UUID, status protocol.UserStatus) (protocol.User, error) {
	if !validStatus(status) {
		return protocol.User{}, ErrInvalid
	}
	return s.store.SetUserStatus(ctx, actor, id, status)
}

func (s *Services) CreateInvite(ctx context.Context, actor AdminActor, in protocol.CreateInviteRequest) (protocol.InviteCode, error) {
	if in.MaxUses != nil && (*in.MaxUses < 1 || *in.MaxUses > math.MaxInt32) {
		return protocol.InviteCode{}, ErrInvalid
	}
	return s.store.CreateInvite(ctx, actor, rand.Text(), in)
}

func (s *Services) RevokeAgent(ctx context.Context, actor AdminActor, id uuid.UUID) (protocol.Agent, error) {
	a, err := s.store.RevokeAgent(ctx, actor, id)
	if err == nil && s.hooks.AgentRevoked != nil {
		hookCtx, cancel := afterCommit(ctx)
		defer cancel()
		s.hooks.AgentRevoked(hookCtx, id, "revoked")
	}
	return a, err
}

func (s *Services) Settings(ctx context.Context, actor AdminActor) (protocol.SystemSettings, error) {
	return s.store.Settings(ctx, actor)
}

func (s *Services) UpdateSettings(ctx context.Context, actor AdminActor, in protocol.UpdateSettingsRequest) (protocol.SystemSettings, error) {
	mode := in.RegistrationMode.Mode
	if mode != protocol.RegistrationModeOpen && mode != protocol.RegistrationModeInviteOnly {
		return protocol.SystemSettings{}, ErrInvalid
	}
	return s.store.UpdateSettings(ctx, actor, in)
}
