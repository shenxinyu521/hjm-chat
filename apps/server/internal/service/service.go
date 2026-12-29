// Package service implements the IM domain shared by HTTP and client WebSocket.
package service

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

type MessageCreatedHook func(ctx context.Context, msg protocol.Message)
type AgentRevokedHook func(ctx context.Context, agentID uuid.UUID, reason string)
type OnlineAgentsProvider interface{ OnlineAgentIDs() []uuid.UUID }
type ApprovalDecider interface {
	DecideApproval(ctx context.Context, userID uuid.UUID, approvalID uuid.UUID, decision protocol.ApprovalDecision, ip string) (protocol.Approval, error)
}

// Hooks are supplied at startup by the Agent gateway. IM runs independently
// when any or all are absent.
type Hooks struct {
	MessageCreated  MessageCreatedHook
	AgentRevoked    AgentRevokedHook
	OnlineAgents    OnlineAgentsProvider
	ApprovalDecider ApprovalDecider
}

type Services struct {
	Auth              *AuthService
	Messages          *MessageService
	store             *store.Store
	events            bus.EventBus
	hooks             Hooks
	membershipChanged func(...uuid.UUID)
}

// ClientGateway is bound once at startup. Membership and revocation changes
// take effect on connected clients only after the store transaction commits.
type ClientGateway interface {
	NotifyMembershipChanged(...uuid.UUID)
	DisconnectSessions(uuid.UUID, ...uuid.UUID)
}

func (s *Services) BindClientGateway(gateway ClientGateway) {
	s.membershipChanged = gateway.NotifyMembershipChanged
	s.Auth.disconnect = gateway.DisconnectSessions
}

func New(st *store.Store, cfg config.Config, events bus.EventBus, hooks Hooks) *Services {
	return &Services{
		Auth:     &AuthService{store: st, secret: []byte(cfg.JWTSecret), refreshTTL: cfg.RefreshTokenTTL, bootstrap: cfg.BootstrapAdminEmail},
		Messages: &MessageService{store: st, events: events, onCreated: hooks.MessageCreated},
		store:    st, events: events, hooks: hooks,
	}
}

func (s *Services) OnlineAgentIDs() []uuid.UUID {
	if s.hooks.OnlineAgents == nil {
		return []uuid.UUID{}
	}
	ids := s.hooks.OnlineAgents.OnlineAgentIDs()
	if ids == nil {
		return []uuid.UUID{}
	}
	return slices.Clone(ids)
}

func (s *Services) DecideApproval(ctx context.Context, userID uuid.UUID, in protocol.ApprovalDecidePayload, ip string) (protocol.Approval, error) {
	if in.ApprovalID == uuid.Nil || (in.Decision != protocol.ApprovalDecisionApproved && in.Decision != protocol.ApprovalDecisionRejected) {
		return protocol.Approval{}, ErrInvalid
	}
	if s.hooks.ApprovalDecider == nil {
		return protocol.Approval{}, ErrNotConfigured
	}
	// The decider owns the transaction, audit and approval.updated broadcast.
	return s.hooks.ApprovalDecider.DecideApproval(ctx, userID, in.ApprovalID, in.Decision, ip)
}

var (
	ErrInvalid       = store.ErrInvalid
	ErrUnauthorized  = store.ErrSession
	ErrForbidden     = store.ErrForbidden
	ErrNotConfigured = errors.New("approval service not configured")
	ErrCredentials   = errors.New("invalid credentials")
)

const MaxSequence = store.MaxSequence

type clientErrorDetail interface {
	ClientDetail() protocol.ErrorDetail
}

// ErrorDetail is shared by the two transports. Never expose SQL, tokens,
// signing diagnostics or an arbitrary callback error to a client.
func ErrorDetail(ctx context.Context, err error) protocol.ErrorDetail {
	var safe clientErrorDetail
	if errors.As(err, &safe) {
		return safe.ClientDetail()
	}
	switch {
	case errors.Is(err, ErrInvalid):
		return protocol.ErrorDetail{Code: "invalid_request", Message: "Invalid request"}
	case errors.Is(err, ErrUnauthorized):
		return protocol.ErrorDetail{Code: "unauthorized", Message: "A valid session is required"}
	case errors.Is(err, ErrCredentials):
		return protocol.ErrorDetail{Code: "invalid_credentials", Message: "Invalid username or password"}
	case errors.Is(err, store.ErrSuspended):
		return protocol.ErrorDetail{Code: "suspended", Message: "Account suspended"}
	case errors.Is(err, store.ErrBlocked):
		return protocol.ErrorDetail{Code: "blocked", Message: "Direct messages are blocked"}
	case errors.Is(err, store.ErrDisbanded):
		return protocol.ErrorDetail{Code: "conversation_disbanded", Message: "This group has been disbanded"}
	case errors.Is(err, store.ErrRecallExpired):
		return protocol.ErrorDetail{Code: "recall_window_expired", Message: "The two-minute recall window has expired"}
	case errors.Is(err, ErrForbidden):
		return protocol.ErrorDetail{Code: "forbidden", Message: "Access denied"}
	case errors.Is(err, store.ErrInvite):
		return protocol.ErrorDetail{Code: "invalid_invite", Message: "A valid invitation is required"}
	case errors.Is(err, store.ErrLastOwner):
		return protocol.ErrorDetail{Code: "last_owner", Message: "Cannot suspend the last active owner"}
	case errors.Is(err, store.ErrNotFound):
		return protocol.ErrorDetail{Code: "not_found", Message: "Resource not found"}
	case errors.Is(err, store.ErrConflict):
		return protocol.ErrorDetail{Code: "conflict", Message: "Resource already exists or has changed"}
	case errors.Is(err, ErrNotConfigured):
		return protocol.ErrorDetail{Code: "not_configured", Message: "Approval service is not configured"}
	case errors.Is(err, context.DeadlineExceeded):
		return protocol.ErrorDetail{Code: "timeout", Message: "Request timed out"}
	default:
		slog.ErrorContext(ctx, "IM operation failed", "error", err)
		return protocol.ErrorDetail{Code: "internal_error", Message: "Operation failed"}
	}
}

func validPage(limit, offset *int64) bool {
	return (limit == nil || *limit >= 1 && *limit <= 100) && (offset == nil || *offset >= 0 && *offset <= MaxSequence)
}

func afterCommit(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
}
