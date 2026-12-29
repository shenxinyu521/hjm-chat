// Package ws implements the authenticated /ws/client gateway.
package ws

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/httpapi/wire"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

const (
	authTimeout  = 5 * time.Second
	idleTimeout  = 60 * time.Second
	writeTimeout = 5 * time.Second
)

type Client struct {
	services *service.Services
	origins  []string
	mu       sync.Mutex
	users    map[uuid.UUID]*userConnections
	// Serialize a user's presence transitions without holding the registry
	// lock while publishing to a potentially remote EventBus.
	presence [256]sync.Mutex
	count    int64
	done     chan struct{}
	handlers sync.WaitGroup
}

type userConnections struct {
	peers     map[*connection]struct{}
	announced bool
}

func NewClient(services *service.Services, allowedOrigins []string) *Client {
	client := &Client{
		services: services,
		origins:  slices.Clone(allowedOrigins),
		users:    make(map[uuid.UUID]*userConnections),
		done:     make(chan struct{}),
	}
	services.BindClientGateway(client)
	return client
}

func (h *Client) OnlineConnectionCount() int64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.count
}

// Close also stops pre-authentication and hijacked connections, which are
// outside http.Server.Shutdown's lifecycle.
func (h *Client) Close() {
	h.mu.Lock()
	select {
	case <-h.done:
	default:
		close(h.done)
	}
	h.mu.Unlock()
	h.handlers.Wait()
}

type closeReason struct {
	code websocket.StatusCode
	text string
}

var (
	shutdown     = closeReason{websocket.StatusGoingAway, "server stopping"}
	resync       = closeReason{websocket.StatusTryAgainLater, "reconnect and sync"}
	unauthorized = closeReason{websocket.StatusPolicyViolation, "authentication required"}
)

type inbound struct {
	kind websocket.MessageType
	body []byte
}

type connection struct {
	gateway *Client
	socket  *websocket.Conn
	ctx     context.Context
	session service.Session
	ip      string
	in      chan inbound
	out     chan delivery
	stop    chan closeReason
	workers sync.WaitGroup
	subMu   sync.Mutex
	subs    map[string]subscription
	typing  map[uuid.UUID]typingState
}

func (h *Client) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	select {
	case <-h.done:
		h.mu.Unlock()
		http.Error(w, "Server stopping", http.StatusServiceUnavailable)
		return
	default:
		h.handlers.Add(1)
	}
	h.mu.Unlock()
	defer h.handlers.Done()
	if origin := r.Header.Get("Origin"); origin != "" && !slices.Contains(h.origins, origin) {
		http.Error(w, "Origin not allowed", http.StatusForbidden)
		return
	}
	socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: h.origins})
	if err != nil {
		slog.DebugContext(r.Context(), "client upgrade rejected", "error", err)
		return
	}
	socket.SetReadLimit(wire.MaxBytes)
	// A hijacked request is no longer governed by the HTTP handler context.
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	p := &connection{gateway: h, socket: socket, ctx: ctx, ip: ip,
		in: make(chan inbound), out: make(chan delivery, 64), stop: make(chan closeReason, 1),
		subs: make(map[string]subscription), typing: make(map[uuid.UUID]typingState)}
	defer func() {
		cancel()
		p.unsubscribeAll()
		if err := socket.CloseNow(); err != nil && !errors.Is(err, net.ErrClosed) {
			slog.DebugContext(ctx, "close client socket", "error", err)
		}
		p.workers.Wait()
	}()
	p.workers.Go(p.read)
	reason := p.run()
	if reason.code != 0 {
		if err := socket.Close(reason.code, reason.text); err != nil && !errors.Is(err, net.ErrClosed) {
			slog.DebugContext(ctx, "client close handshake", "error", err)
		}
	}
}

func (p *connection) read() {
	defer close(p.in)
	for {
		kind, data, err := p.socket.Read(p.ctx)
		if err != nil {
			slog.DebugContext(p.ctx, "client reader stopped", "error", err)
			return
		}
		select {
		case p.in <- inbound{kind, data}:
		case <-p.ctx.Done():
			return
		}
	}
}

// The connection loop is the sole writer. Subscription workers only enqueue
// frames, so an ack always precedes its matching message.created on this socket.
func (p *connection) write(data []byte) bool {
	ctx, cancel := context.WithTimeout(p.ctx, writeTimeout)
	defer cancel()
	if err := p.socket.Write(ctx, websocket.MessageText, data); err != nil {
		slog.DebugContext(ctx, "write client frame", "error", err)
		return false
	}
	return true
}

func (p *connection) reply(kind, reqID string, payload any) bool {
	data, err := service.EncodeFrame(kind, reqID, payload)
	if err != nil {
		slog.ErrorContext(p.ctx, "encode client response", "error", err)
		return false
	}
	return p.write(data)
}

func (p *connection) fail(reqID string, err error) bool {
	return p.reply(protocol.ClientError, reqID, service.ErrorDetail(p.ctx, err))
}

func (p *connection) run() closeReason {
	// Use a separate deadline for authentication. Cancelling a coder/websocket
	// Read closes the transport and would prevent sending the timeout error.
	auth, cancel := context.WithTimeout(p.ctx, authTimeout)
	defer cancel()
	var first inbound
	select {
	case <-p.gateway.done:
		return shutdown
	case <-auth.Done():
		p.reply(protocol.ClientError, "", protocol.ErrorDetail{Code: "auth_timeout", Message: "Authenticate within 5 seconds"})
		return unauthorized
	case frame, ok := <-p.in:
		if !ok {
			return closeReason{}
		}
		first = frame
	}
	env, payload, ok := wire.DecodeClient(first.body)
	credentials, isAuth := payload.(*protocol.AuthPayload)
	if first.kind != websocket.MessageText || !ok || !isAuth {
		p.fail(env.ReqID, service.ErrUnauthorized)
		return unauthorized
	}
	session, err := p.gateway.services.Auth.Authenticate(auth, credentials.AccessToken)
	if err != nil {
		p.fail(env.ReqID, err)
		return unauthorized
	}
	p.session = session
	// Register before reading memberships to cover concurrent joins/leaves.
	p.gateway.register(p)
	defer p.gateway.unregister(p)
	// If a suspension raced with authentication before register, its
	// disconnect notification could not have seen this peer yet.
	if err := p.gateway.services.Auth.CheckSession(auth, session); err != nil {
		p.fail(env.ReqID, err)
		return unauthorized
	}
	cancel()
	if err := p.refresh(); err != nil {
		p.fail(env.ReqID, err)
		return resync
	}
	if !p.reply(protocol.ClientAuthOk, env.ReqID, protocol.AuthOkPayload{
		User: session.User, OnlineAgents: p.gateway.services.OnlineAgentIDs(),
	}) {
		return closeReason{}
	}
	p.gateway.announce(p)
	return p.loop()
}

func (p *connection) loop() closeReason {
	idle := time.NewTimer(idleTimeout)
	defer idle.Stop()
	expiry := time.NewTimer(time.Until(p.session.ExpiresAt))
	defer expiry.Stop()
	for {
		select {
		case <-p.gateway.done:
			return shutdown
		case reason := <-p.stop:
			return reason
		case <-idle.C:
			return closeReason{websocket.StatusGoingAway, "read timeout"}
		case <-expiry.C:
			p.fail("", service.ErrUnauthorized)
			return unauthorized
		case event := <-p.out:
			// Ignore events already queued for a membership that has ended.
			if event.ctx.Err() == nil && !p.write(event.data) {
				return closeReason{}
			}
		case frame, ok := <-p.in:
			if !ok {
				return closeReason{}
			}
			idle.Reset(idleTimeout)
			if !p.handle(frame) {
				return unauthorized
			}
		}
	}
}

func (h *Client) register(p *connection) {
	h.mu.Lock()
	defer h.mu.Unlock()
	id := p.session.User.ID
	if h.users[id] == nil {
		h.users[id] = &userConnections{peers: make(map[*connection]struct{})}
	}
	h.users[id].peers[p] = struct{}{}
	h.count++
}

func (h *Client) announce(p *connection) {
	id := p.session.User.ID
	gate := &h.presence[id[0]]
	gate.Lock()
	defer gate.Unlock()
	h.mu.Lock()
	first := !h.users[id].announced
	h.users[id].announced = true
	h.mu.Unlock()
	if first {
		h.services.Presence(p.ctx, id, true)
	}
}

func (h *Client) unregister(p *connection) {
	p.unsubscribeAll()
	id := p.session.User.ID
	gate := &h.presence[id[0]]
	gate.Lock()
	defer gate.Unlock()
	h.mu.Lock()
	user := h.users[id]
	delete(user.peers, p)
	h.count--
	last := len(user.peers) == 0
	if last {
		delete(h.users, id)
	}
	h.mu.Unlock()
	if last && user.announced {
		h.services.Presence(p.ctx, id, false)
	}
}

func (h *Client) connections(ids []uuid.UUID) []*connection {
	h.mu.Lock()
	defer h.mu.Unlock()
	var peers []*connection
	seen := make(map[uuid.UUID]bool)
	for _, id := range ids {
		if h.users[id] == nil || seen[id] {
			continue
		}
		seen[id] = true
		for p := range h.users[id].peers {
			peers = append(peers, p)
		}
	}
	return peers
}

func (p *connection) disconnect(reason closeReason) {
	select {
	case p.stop <- reason:
	default: // Already closing.
	}
}

func (h *Client) DisconnectUser(id uuid.UUID) {
	for _, p := range h.connections([]uuid.UUID{id}) {
		p.unsubscribeAll()
		p.disconnect(unauthorized)
	}
}

// DisconnectSessions covers all sockets sharing a device without affecting
// another device of the same user or dropping its presence.
func (h *Client) DisconnectSessions(userID uuid.UUID, ids ...uuid.UUID) {
	for _, p := range h.connections([]uuid.UUID{userID}) {
		if slices.Contains(ids, p.session.SessionID) {
			p.unsubscribeAll()
			p.disconnect(unauthorized)
		}
	}
}
