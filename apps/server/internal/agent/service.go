// Package agent implements HAP v1, Agent management and human approval decisions.
//
// Construct a single Service with NewService(pool, events). Mount
// NewHTTPHandler(s).MountRoutes on the root chi router and register
// NewGateway(s).ServeWS at /ws/agent. The same gateway exposes the hooks
// for IM dispatch, presence snapshots, moderation and approval decisions.
package agent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type Service struct {
	db       store
	events   bus.EventBus
	sessions sessions
	// Keep post-commit announcements by different Agents in sequence order.
	// Only PostgreSQL allocates seq; these locks contain no message counters.
	announce [256]sync.Mutex
}

func NewService(pool *pgxpool.Pool, events bus.EventBus) *Service {
	return &Service{db: store{pool}, events: events, sessions: sessions{online: make(map[uuid.UUID]*session)}}
}

// Error carries only client-safe details. Callers can use errors.As to
// translate the same domain error to a REST response or a client WS frame.
type Error struct {
	Status int
	protocol.ErrorDetail
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func (e *Error) ClientDetail() protocol.ErrorDetail { return e.ErrorDetail }

func failure(status int, code, message string) *Error {
	return &Error{status, protocol.ErrorDetail{Code: code, Message: message}}
}

var (
	errInvalid = failure(http.StatusBadRequest, "invalid_payload", "Invalid payload")
	errToken   = failure(http.StatusUnauthorized, "invalid_agent_token", "Invalid or inactive Agent token")
	errOwner   = failure(http.StatusForbidden, "agent_owner_required", "Only the Agent owner can perform this action")
	errMember  = failure(http.StatusForbidden, "not_a_member", "An active conversation member is required")
	errAgent   = failure(http.StatusNotFound, "agent_not_found", "Agent not found")
	errRevoked = failure(http.StatusConflict, "agent_revoked", "The Agent was revoked")
	errExpired = failure(http.StatusConflict, "approval_expired", "Approval has expired")
	errDecided = failure(http.StatusConflict, "approval_already_decided", "Approval was already decided")
	errStream  = failure(http.StatusConflict, "stream_not_active", "Stream is not active in this conversation")
)

const tokenPrefixLen = 14

var handlePattern = regexp.MustCompile("^[a-z0-9-]+$")

func tokenHash(token string) string {
	digest := sha256.Sum256([]byte(token))
	return hex.EncodeToString(digest[:])
}

func newToken() (string, error) {
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return "", fmt.Errorf("generate Agent token: %w", err)
	}
	return "hjm_ag_" + hex.EncodeToString(key[:]), nil
}

func validCapabilities(c *protocol.AgentCapabilities) bool {
	if c != nil {
		for _, command := range c.Commands {
			if strings.TrimSpace(command.Name) == "" {
				return false
			}
		}
	}
	return true
}

func valueOr[T any](p *T, fallback T) T {
	if p == nil {
		return fallback
	}
	return *p
}

func (s *Service) ListAgents(ctx context.Context, userID uuid.UUID) ([]protocol.Agent, error) {
	return s.db.listAgents(ctx, userID)
}

func (s *Service) CreateAgent(ctx context.Context, userID uuid.UUID, req protocol.CreateAgentRequest) (protocol.AgentTokenResponse, error) {
	if !handlePattern.MatchString(req.Handle) || strings.TrimSpace(req.DisplayName) == "" || !validCapabilities(req.Capabilities) {
		return protocol.AgentTokenResponse{}, errInvalid
	}
	switch valueOr(req.Mode, protocol.AgentModeReverseWS) {
	case protocol.AgentModeReverseWS, protocol.AgentModeWebhook, protocol.AgentModeLocalMCP:
	default:
		return protocol.AgentTokenResponse{}, errInvalid
	}
	token, err := newToken()
	if err != nil {
		return protocol.AgentTokenResponse{}, err
	}
	agent, err := s.db.createAgent(ctx, userID, req, token[:tokenPrefixLen], tokenHash(token))
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "agents_handle_key" {
			return protocol.AgentTokenResponse{}, failure(http.StatusConflict, "handle_taken", "Agent handle is already in use")
		}
		return protocol.AgentTokenResponse{}, err
	}
	return protocol.AgentTokenResponse{Agent: agent, Token: token}, nil
}

func (s *Service) UpdateAgent(ctx context.Context, userID, agentID uuid.UUID, req protocol.UpdateAgentRequest) (protocol.Agent, error) {
	if req == (protocol.UpdateAgentRequest{}) ||
		req.DisplayName != nil && strings.TrimSpace(*req.DisplayName) == "" ||
		req.Status != nil && *req.Status != "active" && *req.Status != "disabled" ||
		!validCapabilities(req.Capabilities) {
		return protocol.Agent{}, errInvalid
	}
	unlock := s.sessions.lock(agentID)
	defer unlock()
	a, err := s.db.updateAgent(ctx, userID, agentID, req)
	if err == nil && a.Status == protocol.AgentStatusDisabled {
		s.kickLocked(ctx, agentID, "disabled")
	}
	return a, err
}

func (s *Service) RotateToken(ctx context.Context, userID, agentID uuid.UUID, ip string) (protocol.AgentTokenResponse, error) {
	token, err := newToken()
	if err != nil {
		return protocol.AgentTokenResponse{}, err
	}
	unlock := s.sessions.lock(agentID)
	defer unlock()
	a, err := s.db.rotateToken(ctx, userID, agentID, token[:tokenPrefixLen], tokenHash(token), ip)
	if err != nil {
		return protocol.AgentTokenResponse{}, err
	}
	s.kickLocked(ctx, agentID, "token_rotated")
	return protocol.AgentTokenResponse{Agent: a, Token: token}, nil
}

func (s *Service) DeleteAgent(ctx context.Context, userID, agentID uuid.UUID, ip string) error {
	unlock := s.sessions.lock(agentID)
	defer unlock()
	expired, err := s.db.deleteAgent(ctx, userID, agentID, ip)
	if err != nil {
		return err
	}
	s.kickLocked(ctx, agentID, "deleted")
	for _, approval := range expired {
		s.publishApproval(ctx, approval)
	}
	return nil
}

func (s *Service) AuthenticateToken(ctx context.Context, token string) (protocol.Agent, error) {
	if len(token) != len("hjm_ag_")+64 || !strings.HasPrefix(token, "hjm_ag_") {
		return protocol.Agent{}, errToken
	}
	return s.db.authenticate(ctx, token[:tokenPrefixLen], tokenHash(token))
}
