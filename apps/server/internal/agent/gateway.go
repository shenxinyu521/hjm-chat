package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// Gateway shares the service's registry with REST and the client WS hooks.
type Gateway struct {
	*Service
	mu       sync.Mutex
	lifetime context.Context
	cancel   context.CancelFunc
	handlers sync.WaitGroup
}

func NewGateway(s *Service) *Gateway {
	ctx, cancel := context.WithCancel(context.Background())
	return &Gateway{Service: s, lifetime: ctx, cancel: cancel}
}

// Close also stops pre-auth and hijacked connections, which are not drained
// by http.Server.Shutdown. Call before closing the database or EventBus.
func (g *Gateway) Close() {
	g.mu.Lock()
	g.cancel()
	g.mu.Unlock()
	g.handlers.Wait()
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.ServeWS(w, r)
}

type session struct {
	id      uuid.UUID
	conn    *websocket.Conn
	streams map[streamKey]uuid.UUID
}

type sessions struct {
	mu     sync.RWMutex
	online map[uuid.UUID]*session
	// Serialize commands and lifecycle transitions for one identity without
	// holding the registry lock across network or database I/O. A fixed set
	// of locks bounds memory even when many different Agents reconnect.
	gates [256]sync.Mutex
}

func (r *sessions) lock(id uuid.UUID) func() {
	m := &r.gates[id[0]]
	m.Lock()
	return m.Unlock
}

func (r *sessions) get(id uuid.UUID) *session {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.online[id]
}

func (r *sessions) replace(id uuid.UUID, next *session) *session {
	r.mu.Lock()
	defer r.mu.Unlock()
	old := r.online[id]
	if next == nil {
		delete(r.online, id)
	} else {
		r.online[id] = next
	}
	return old
}

func (s *Service) OnlineAgentIDs() []uuid.UUID {
	s.sessions.mu.RLock()
	defer s.sessions.mu.RUnlock()
	ids := make([]uuid.UUID, 0, len(s.sessions.online))
	for id := range s.sessions.online {
		ids = append(ids, id)
	}
	return ids
}

func (s *Service) OnlineAgentCount() int64 {
	s.sessions.mu.RLock()
	defer s.sessions.mu.RUnlock()
	return int64(len(s.sessions.online))
}

func (p *session) send(ctx context.Context, kind, reqID string, payload any) error {
	data, err := encodeFrame(kind, reqID, payload)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := p.conn.Write(ctx, websocket.MessageText, data); err != nil {
		return fmt.Errorf("send %s: %w", kind, err)
	}
	return nil
}

func (s *Service) deliver(ctx context.Context, id uuid.UUID, kind string, payload any) {
	unlock := s.sessions.lock(id)
	defer unlock()
	if p := s.sessions.get(id); p != nil && ctx.Err() == nil {
		if err := p.send(ctx, kind, "", payload); err != nil {
			slog.WarnContext(ctx, "HAP delivery failed", "agent", id, "type", kind, "error", err)
		}
	}
}

func (s *Service) presence(ctx context.Context, id uuid.UUID, online bool) {
	s.publish(ctx, "presence", protocol.ClientPresenceUpdated, protocol.PresenceUpdatedPayload{
		ActorKind: protocol.ActorKindAgent, ActorID: id, Online: online,
	})
}

func (s *Service) KickAgent(agentID uuid.UUID, reason string) {
	s.AgentRevoked(context.Background(), agentID, reason)
}

// AgentRevoked matches the IM post-commit hook for an administrative revoke.
func (s *Service) AgentRevoked(ctx context.Context, agentID uuid.UUID, reason string) {
	unlock := s.sessions.lock(agentID)
	defer unlock()
	s.kickLocked(ctx, agentID, reason)
}

func (s *Service) kickLocked(ctx context.Context, id uuid.UUID, reason string) {
	if p := s.sessions.replace(id, nil); p != nil {
		s.terminate(ctx, p, reason)
		s.presence(ctx, id, false)
	}
}

func (s *Service) terminate(ctx context.Context, p *session, reason string) {
	if reason == "" {
		reason = "disconnected"
	}
	if err := p.send(context.WithoutCancel(ctx), protocol.AgentKicked, "", protocol.AgentKickedPayload{Reason: reason}); err != nil {
		slog.DebugContext(ctx, "send Agent kick", "agent", p.id, "error", err)
	}
	// Close waits for the peer's close frame. Do not make token rotation or
	// the next session depend on a kicked client's response.
	go closeSocket(p.conn, websocket.StatusPolicyViolation, "Agent disconnected")
	s.failStreams(ctx, p)
}

func closeSocket(conn *websocket.Conn, status websocket.StatusCode, reason string) {
	if err := conn.Close(status, reason); err != nil && !errors.Is(err, net.ErrClosed) {
		slog.Debug("close HAP socket", "error", err)
	}
}

func (g *Gateway) register(ctx context.Context, p *session, digest, reqID string) error {
	unlock := g.sessions.lock(p.id)
	defer unlock()
	// Authentication may precede Upgrade. Recheck under the rotation gate
	// before the connection can replace a more recently authenticated one.
	if err := g.db.checkToken(ctx, p.id, digest); err != nil {
		return err
	}
	old := g.sessions.replace(p.id, p)
	if err := p.send(ctx, protocol.AgentWelcome, reqID, protocol.AgentWelcomePayload{AgentID: p.id}); err != nil {
		g.sessions.replace(p.id, old)
		return err
	}
	if old != nil {
		g.terminate(ctx, old, "replaced_by_new_connection")
	} else {
		g.presence(ctx, p.id, true)
	}
	return nil
}

func (g *Gateway) unregister(ctx context.Context, p *session) {
	unlock := g.sessions.lock(p.id)
	defer unlock()
	// A replaced socket must never remove the new session or report it offline.
	if g.sessions.get(p.id) != p {
		return
	}
	g.sessions.replace(p.id, nil)
	g.failStreams(ctx, p)
	g.presence(ctx, p.id, false)
}

func (g *Gateway) ServeWS(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	if g.lifetime.Err() != nil {
		g.mu.Unlock()
		writeFailure(w, r, failure(http.StatusServiceUnavailable, "server_stopping", "Server is stopping"))
		return
	}
	g.handlers.Add(1)
	g.mu.Unlock()
	defer g.handlers.Done()

	var agent protocol.Agent
	var token, reqID string
	if values := r.Header.Values("Authorization"); len(values) != 0 {
		parts := strings.Fields(values[0])
		if len(values) != 1 || len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
			writeFailure(w, r, errToken)
			return
		}
		token = parts[1]
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		var err error
		agent, err = g.AuthenticateToken(ctx, token)
		cancel()
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		// Accept already sent an HTTP error.
		return
	}
	defer func() {
		if err := conn.CloseNow(); err != nil && !errors.Is(err, net.ErrClosed) {
			slog.Debug("release HAP socket", "error", err)
		}
	}()
	conn.SetReadLimit(maxFrameBytes)
	// A hijacked HTTP request no longer owns the connection's lifetime.
	ctx := g.lifetime
	p := &session{conn: conn, streams: make(map[streamKey]uuid.UUID)}
	if token == "" {
		authCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		kind, data, readErr := conn.Read(authCtx)
		cancel()
		if readErr != nil {
			return
		}
		env, payload, decodeErr := decodeFrame(data)
		auth, ok := payload.(*protocol.AgentAuthPayload)
		reqID = env.ReqID
		if kind != websocket.MessageText || decodeErr != nil || !ok {
			err = errToken
		} else {
			token = auth.Token
			authCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			agent, err = g.AuthenticateToken(authCtx, token)
			cancel()
		}
	}
	if err == nil {
		p.id = agent.ID
		regCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err = g.register(regCtx, p, tokenHash(token), reqID)
		cancel()
	}
	if err != nil {
		if sendErr := p.send(ctx, protocol.AgentError, reqID, clientError(ctx, err).ErrorDetail); sendErr != nil {
			slog.DebugContext(ctx, "send HAP authentication error", "error", sendErr)
		}
		closeSocket(conn, websocket.StatusPolicyViolation, "Authentication failed")
		return
	}
	defer g.unregister(ctx, p)
	for {
		readCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
		kind, data, err := conn.Read(readCtx)
		cancel()
		if err != nil {
			return
		}
		if !g.process(ctx, p, kind, data) {
			return
		}
	}
}

func (g *Gateway) process(ctx context.Context, p *session, kind websocket.MessageType, data []byte) bool {
	env, payload, err := decodeFrame(data)
	if kind != websocket.MessageText {
		err = errInvalid
	}
	unlock := g.sessions.lock(p.id)
	defer unlock()
	if g.sessions.get(p.id) != p {
		return false
	}
	opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err == nil {
		err = g.handle(opCtx, p, env.ReqID, payload)
	}
	if err != nil {
		if sendErr := p.send(ctx, protocol.AgentError, env.ReqID, clientError(ctx, err).ErrorDetail); sendErr != nil {
			slog.DebugContext(ctx, "send HAP error", "agent", p.id, "error", sendErr)
			return false
		}
	}
	return true
}

func (g *Gateway) handle(ctx context.Context, p *session, reqID string, payload any) error {
	switch v := payload.(type) {
	case *protocol.AgentHelloPayload:
		if !validCapabilities(&v.Capabilities) {
			return errInvalid
		}
		return g.db.setCapabilities(ctx, p.id, v.Capabilities)
	case *protocol.EmptyPayload:
		return p.send(ctx, protocol.AgentPong, reqID, protocol.EmptyPayload{})
	case *protocol.MessageSendPayload:
		return g.sendMessage(ctx, p.id, *v)
	case *protocol.StreamStartPayload:
		return g.startStream(ctx, p, *v)
	case *protocol.StreamDeltaPayload:
		return g.sendDelta(ctx, p, *v)
	case *protocol.StreamEndPayload:
		return g.endStream(ctx, p, *v)
	case *protocol.ApprovalRequestPayload:
		_, err := g.CreateApprovalMessage(ctx, p.id, *v)
		return err
	default: // agent.auth is only legal as the first frame.
		return errInvalid
	}
}
