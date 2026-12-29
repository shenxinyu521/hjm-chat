package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/db"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type fixture struct {
	t            *testing.T
	pool         *pgxpool.Pool
	gw           *Gateway
	server       *httptest.Server
	owner, other uuid.UUID
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Guard the DSN before dialing and the selected database and schema before
// migration. No test uses DATABASE_URL or truncates a shared table.
func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn, err := config.TestDatabaseURL()
	must(t, err)
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := "hap_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	cfg.ConnConfig.RuntimeParams["hjm.test_schema"] = schema
	cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	t.Cleanup(pool.Close)
	var name string
	must(t, pool.QueryRow(ctx, "SELECT current_database()").Scan(&name))
	if name != cfg.ConnConfig.Database || !strings.HasSuffix(name, "_test") {
		t.Fatal("refusing to test outside the dedicated test database")
	}
	_, err = pool.Exec(ctx, `DO $$ BEGIN
        EXECUTE format('CREATE SCHEMA %I', current_setting('hjm.test_schema'));
    END $$`)
	must(t, err)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		_, err := pool.Exec(cleanup, `DO $$ BEGIN
            IF current_schema() IS DISTINCT FROM current_setting('hjm.test_schema')
                OR current_schema() !~ '^hap_test_[0-9a-f]{32}$' THEN
                RAISE EXCEPTION 'wrong cleanup schema';
            END IF;
            EXECUTE format('DROP SCHEMA %I CASCADE', current_setting('hjm.test_schema'));
        END $$`)
		if err != nil {
			t.Errorf("clean up isolated schema: %v", err)
		}
	})
	var active string
	must(t, pool.QueryRow(ctx, "SELECT current_schema()").Scan(&active))
	if active != schema {
		t.Fatal("unexpected test schema")
	}
	t.Logf("PostgreSQL %s / %s", name, schema)
	must(t, db.Migrate(ctx, pool))
	return pool
}

func setup(t *testing.T) *fixture {
	t.Helper()
	pool := testPool(t)
	events := bus.NewMemoryBus()
	s := NewService(pool, events)
	f := &fixture{t: t, pool: pool, gw: NewGateway(s), owner: uuid.New(), other: uuid.New()}
	f.exec(`INSERT INTO users (id, username, email, display_name, password_hash) VALUES
        ($1, 'owner', 'owner@example.invalid', 'Owner', 'fixture'),
        ($2, 'other', 'other@example.invalid', 'Other', 'fixture')`, f.owner, f.other)
	type authKey struct{}
	auth := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if id, err := uuid.Parse(r.Header.Get("X-Fixture-User")); err == nil {
				r = r.WithContext(context.WithValue(r.Context(), authKey{}, id))
			}
			next.ServeHTTP(w, r)
		})
	}
	router := chi.NewRouter()
	NewHTTPHandler(s).MountRoutes(router, auth, func(ctx context.Context) (uuid.UUID, bool) {
		id, ok := ctx.Value(authKey{}).(uuid.UUID)
		return id, ok
	})
	router.Get("/ws/agent", f.gw.ServeWS)
	f.server = httptest.NewServer(router)
	t.Cleanup(func() {
		f.server.Close()
		f.gw.Close()
		if err := events.Close(); err != nil {
			t.Error(err)
		}
	})
	return f
}

func (f *fixture) exec(query string, args ...any) {
	f.t.Helper()
	_, err := f.pool.Exec(f.t.Context(), query, args...)
	must(f.t, err)
}

func queryOne[T any](f *fixture, query string, args ...any) T {
	f.t.Helper()
	var value T
	must(f.t, f.pool.QueryRow(f.t.Context(), query, args...).Scan(&value))
	return value
}

func (f *fixture) request(user uuid.UUID, method, path, body string, status int) []byte {
	f.t.Helper()
	ctx, cancel := context.WithTimeout(f.t.Context(), 8*time.Second)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, method, f.server.URL+"/api/v1/"+path, strings.NewReader(body))
	must(f.t, err)
	if user != uuid.Nil {
		r.Header.Set("X-Fixture-User", user.String())
	}
	r.Header.Set("Content-Type", "application/json")
	res, err := f.server.Client().Do(r)
	must(f.t, err)
	data, err := io.ReadAll(res.Body)
	must(f.t, res.Body.Close())
	must(f.t, err)
	if res.StatusCode != status || res.Header.Get("Cache-Control") != "no-store" || !json.Valid(data) {
		f.t.Fatalf("%s %s: expected HTTP %d, got %d", method, path, status, res.StatusCode)
	}
	return data
}

func fromJSON[T any](t *testing.T, data []byte) T {
	t.Helper()
	var result T
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	decoder.UseNumber()
	must(t, decoder.Decode(&result))
	return result
}

func (f *fixture) create(handle string) protocol.AgentTokenResponse {
	f.t.Helper()
	body, err := json.Marshal(protocol.CreateAgentRequest{Handle: handle, DisplayName: "Ops"})
	must(f.t, err)
	return fromJSON[protocol.AgentTokenResponse](f.t, f.request(f.owner, "POST", "agents", string(body), 201))
}

func (f *fixture) group(agents ...uuid.UUID) uuid.UUID {
	f.t.Helper()
	conv := uuid.New()
	f.exec(`INSERT INTO conversations(id, kind, created_by) VALUES ($1, 'group', $2)`, conv, f.owner)
	f.exec(`INSERT INTO conversation_members(conversation_id, actor_kind, actor_id) VALUES ($1, 'human', $2)`, conv, f.owner)
	for _, id := range agents {
		f.exec(`INSERT INTO conversation_members(conversation_id, actor_kind, actor_id) VALUES ($1, 'agent', $2)`, conv, id)
	}
	return conv
}

func (f *fixture) subscribe(topic string) <-chan []byte {
	f.t.Helper()
	ch, stop, err := f.gw.events.Subscribe(f.t.Context(), topic)
	must(f.t, err)
	f.t.Cleanup(stop)
	return ch
}

func event[T any](t *testing.T, ch <-chan []byte, kind string) T {
	t.Helper()
	select {
	case data := <-ch:
		env := fromJSON[protocol.Envelope](t, data)
		if env.Type != kind || env.TS.IsZero() {
			t.Fatalf("expected %s, got %s", kind, env.Type)
		}
		_, err := env.DecodeServerToClient()
		must(t, err)
		return fromJSON[T](t, env.Payload)
	case <-time.After(5 * time.Second):
		t.Fatalf("missing bus event %s", kind)
	}
	var zero T
	return zero
}

func assertQuiet(t *testing.T, ch <-chan []byte) {
	t.Helper()
	select {
	case data := <-ch:
		t.Fatalf("unexpected event %s", fromJSON[protocol.Envelope](t, data).Type)
	default:
	}
}

func (f *fixture) dial(bearer string, status int) *websocket.Conn {
	f.t.Helper()
	opts := &websocket.DialOptions{HTTPHeader: make(http.Header)}
	if bearer != "" {
		opts.HTTPHeader.Set("Authorization", "Bearer "+bearer)
	}
	ctx, cancel := context.WithTimeout(f.t.Context(), 5*time.Second)
	defer cancel()
	conn, res, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.server.URL, "http")+"/ws/agent", opts)
	if status != 101 {
		if err == nil || res == nil || res.StatusCode != status {
			f.t.Fatalf("expected upgrade rejection %d, got %v", status, err)
		}
		must(f.t, res.Body.Close())
		return nil
	}
	must(f.t, err)
	f.t.Cleanup(func() {
		if err := conn.CloseNow(); err != nil && !errors.Is(err, net.ErrClosed) {
			f.t.Error(err)
		}
	})
	return conn
}

func (f *fixture) connect(a protocol.AgentTokenResponse, header bool) *websocket.Conn {
	f.t.Helper()
	var conn *websocket.Conn
	if header {
		conn = f.dial(a.Token, 101)
	} else {
		conn = f.dial("", 101)
		send(f.t, conn, protocol.AgentAuth, protocol.AgentAuthPayload{Token: a.Token})
	}
	welcome := receive[protocol.AgentWelcomePayload](f.t, conn, protocol.AgentWelcome)
	if welcome.AgentID != a.Agent.ID {
		f.t.Fatal("welcome identified the wrong Agent")
	}
	return conn
}

func send(t *testing.T, conn *websocket.Conn, kind string, payload any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	frame, err := json.Marshal(map[string]any{"type": kind, "req_id": "fixture", "ts": time.Now().UTC(), "payload": payload})
	must(t, err)
	must(t, conn.Write(ctx, websocket.MessageText, frame))
}

func receive[T any](t *testing.T, conn *websocket.Conn, kind string) T {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	typ, data, err := conn.Read(ctx)
	must(t, err)
	env := fromJSON[protocol.Envelope](t, data)
	if typ != websocket.MessageText || env.Type != kind || env.TS.IsZero() {
		t.Fatalf("expected %s, got %s", kind, env.Type)
	}
	_, err = env.DecodeServerToAgent()
	must(t, err)
	if kind == protocol.AgentPong && env.ReqID != "fixture" {
		t.Fatal("lost request ID")
	}
	return fromJSON[T](t, env.Payload)
}

// An ordered ping/pong round trip proves earlier commands were processed and
// catches unintended private events without timing-based negative assertions.
func barrier(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	send(t, conn, protocol.AgentPing, protocol.EmptyPayload{})
	receive[protocol.EmptyPayload](t, conn, protocol.AgentPong)
}

func kicked(t *testing.T, conn *websocket.Conn, reason string) {
	t.Helper()
	if got := receive[protocol.AgentKickedPayload](t, conn, protocol.AgentKicked); got.Reason != reason {
		t.Fatalf("expected kick %q, got %q", reason, got.Reason)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("expected policy close after kick, got %v", err)
	}
}

func TestAgentManagementAndTokenRotation(t *testing.T) {
	f := setup(t)
	ctx := t.Context()
	f.request(uuid.Nil, "GET", "agents", "", 401)
	if list := fromJSON[protocol.ListAgentsResponse](t, f.request(f.owner, "GET", "agents", "", 200)); list.Agents == nil || len(list.Agents) != 0 {
		t.Fatal("expected an empty Agent array")
	}
	for _, invalid := range []string{
		`{"handle":"Bad","display_name":"Ops"}`, `{"handle":"ops","display_name":"Ops","mode":"bogus"}`,
		`{"handle":"ops","display_name":"Ops","token":"forged"}`, `{"handle":"a","display_name":"Ops"}{}`,
		`{"handle":"ops","display_name":"Ops","capabilities":{"commands":[{"name":"test"}]}}`,
	} {
		f.request(f.owner, "POST", "agents", invalid, 400)
	}
	a := f.create("ops")
	id := a.Agent.ID
	path := "agents/" + id.String()
	if !regexp.MustCompile(`^hjm_ag_[0-9a-f]{64}$`).MatchString(a.Token) || a.Agent.TokenPrefix != a.Token[:14] || a.Agent.OwnerUserID != f.owner {
		t.Fatal("incorrect token format or owner")
	}
	if got := queryOne[string](f, "SELECT token_hash FROM agents WHERE id=$1", id); got != fmt.Sprintf("%x", sha256.Sum256([]byte(a.Token))) {
		t.Fatal("Agent token was not stored as SHA-256 hex")
	}
	f.request(f.other, "POST", "agents", `{"handle":"ops","display_name":"duplicate"}`, 409)
	for _, user := range []uuid.UUID{f.owner, f.other} {
		data := f.request(user, "GET", "agents", "", 200)
		list := fromJSON[protocol.ListAgentsResponse](t, data)
		if len(list.Agents) != 1 || list.Agents[0].ID != id || bytes.Contains(data, []byte(a.Token)) {
			t.Fatal("Agent list or token exposure is incorrect")
		}
	}
	f.request(f.other, "PATCH", path, `{"status":"disabled"}`, 403)
	f.request(f.other, "POST", path+"/rotate-token", "", 403)
	f.request(f.other, "DELETE", path, "", 403)
	for _, invalid := range []string{`{}`, `{"display_name":""}`, `{"status":"revoked"}`, `{"handle":"new"}`, `{"description":null}`} {
		f.request(f.owner, "PATCH", path, invalid, 400)
	}
	updated := fromJSON[protocol.AgentResponse](t, f.request(f.owner, "PATCH", path, `{"display_name":"Operator","capabilities":{"streaming":true}}`, 200))
	if updated.Agent.DisplayName != "Operator" || !valueOr(updated.Agent.Capabilities.Streaming, false) {
		t.Fatal("PATCH did not persist")
	}
	conn := f.connect(a, true)
	next := fromJSON[protocol.AgentTokenResponse](t, f.request(f.owner, "POST", path+"/rotate-token", "", 200))
	kicked(t, conn, "token_rotated")
	if next.Token == a.Token || next.Agent.TokenPrefix != next.Token[:14] {
		t.Fatal("token not rotated")
	}
	if _, err := f.gw.AuthenticateToken(ctx, a.Token); !errors.Is(err, errToken) {
		t.Fatalf("old token accepted: %v", err)
	}
	f.dial(a.Token, 401)
	if err := f.gw.register(ctx, &session{id: id}, tokenHash(a.Token), ""); !errors.Is(err, errToken) {
		t.Fatal("pre-rotation authentication race accepted")
	}
	conn = f.connect(next, false)
	f.request(f.owner, "PATCH", path, `{"status":"disabled"}`, 200)
	kicked(t, conn, "disabled")
	f.dial(next.Token, 401)
	if list, err := f.gw.ListAgents(ctx, f.other); err != nil || len(list) != 0 {
		t.Fatal("inactive Agent exposed to another user")
	}
	if list, err := f.gw.ListAgents(ctx, f.owner); err != nil || len(list) != 1 {
		t.Fatal("owner lost inactive Agent")
	}
	f.request(f.owner, "PATCH", path, `{"status":"active"}`, 200)
	conn = f.connect(next, true)
	f.request(f.owner, "DELETE", path, "", 200)
	kicked(t, conn, "deleted")
	f.dial(next.Token, 401)
	f.request(f.owner, "DELETE", path, "", 404)
	if n := queryOne[int](f, `SELECT count(DISTINCT action) FROM audit_logs WHERE actor_id=$1 AND target_id=$2
        AND action IN ('agent.token.rotate','agent.delete') AND ip_address <> ''`, f.owner, id.String()); n != 2 {
		t.Fatal("missing Agent governance audit records")
	}
}

func TestHandshakeHelloPresenceAndKick(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	presence := f.subscribe("presence")
	bad := f.dial("", 101)
	send(t, bad, protocol.AgentPing, protocol.EmptyPayload{})
	if receive[protocol.ErrorDetail](t, bad, protocol.AgentError).Code != "invalid_agent_token" {
		t.Fatal("accepted unauthenticated command")
	}
	assertQuiet(t, presence)
	first := f.connect(a, false)
	online := event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated)
	if online.ActorKind != protocol.ActorKindAgent || online.ActorID != a.Agent.ID || !online.Online ||
		f.gw.OnlineAgentCount() != 1 || !slices.Equal(f.gw.OnlineAgentIDs(), []uuid.UUID{a.Agent.ID}) {
		t.Fatal("invalid online presence")
	}
	caps := protocol.AgentCapabilities{Streaming: new(true), Approvals: new(false), Commands: []protocol.AgentCommand{{Name: "status", Description: "节点状态"}}}
	send(t, first, protocol.AgentHello, protocol.AgentHelloPayload{Capabilities: caps})
	barrier(t, first)
	got := queryOne[protocol.AgentCapabilities](f, "SELECT capabilities FROM agents WHERE id=$1 AND last_seen_at IS NOT NULL", a.Agent.ID)
	if !valueOr(got.Streaming, false) || valueOr(got.Approvals, true) || !slices.Equal(got.Commands, caps.Commands) {
		t.Fatal("incorrect capabilities")
	}
	second := f.connect(a, true)
	kicked(t, first, "replaced_by_new_connection")
	barrier(t, second)
	assertQuiet(t, presence)
	if f.gw.OnlineAgentCount() != 1 {
		t.Fatal("replacement changed online count")
	}
	f.gw.KickAgent(a.Agent.ID, "revoked")
	kicked(t, second, "revoked")
	offline := event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated)
	if offline.Online || offline.ActorID != a.Agent.ID || f.gw.OnlineAgentCount() != 0 {
		t.Fatal("missing offline presence")
	}
}

func TestDispatchMentionPrivacyAndContext(t *testing.T) {
	f := setup(t)
	a, b := f.create("ops"), f.create("ops-agent")
	ops, longer := f.connect(a, true), f.connect(b, false)
	conv := f.group(a.Agent.ID, b.Agent.ID)
	f.exec(`INSERT INTO messages (conversation_id, seq, sender_kind, sender_id, blocks, plain_text)
        SELECT $1, number, 'human', $2, '[]'::jsonb, 'history-' || number::text FROM generate_series(1, 16) AS number`,
		conv, f.owner)
	f.exec("UPDATE conversations SET last_seq=16 WHERE id=$1", conv)
	f.exec("UPDATE messages SET status='recalled' WHERE conversation_id=$1 AND seq=14", conv)
	msg := queryOne[protocol.Message](f, "SELECT to_jsonb(m) FROM messages m WHERE conversation_id=$1 AND seq=15", conv)
	dispatch := func(text string) {
		t.Helper()
		msg.PlainText = text
		f.gw.DispatchMessage(t.Context(), msg)
	}
	for _, text := range []string{"unrelated", "mail@ops", "mail@ops-agent.com", "@ops_team", "@ops-agent-extra", "@ops.local"} {
		dispatch(text)
	}
	barrier(t, ops)
	barrier(t, longer)
	dispatch("请@OPS-AGENT，检查状态")
	got := receive[protocol.EventMessagePayload](t, longer, protocol.AgentEventMessage)
	if !got.Mentioned || got.Message.ID != msg.ID || len(got.ContextMessages) != 12 {
		t.Fatal("missing mention or context")
	}
	for i, m := range got.ContextMessages {
		if m.ConversationID != conv || m.Seq != int64(i+2) || m.Status != protocol.MessageStatusFinal {
			t.Fatalf("context leaked or reordered at %d", i)
		}
	}
	barrier(t, ops)
	f.exec(`UPDATE conversation_members SET agent_context_policy='full_channel'
        WHERE conversation_id=$1 AND actor_kind='agent' AND actor_id=$2`, conv, a.Agent.ID)
	dispatch("plain")
	full := receive[protocol.EventMessagePayload](t, ops, protocol.AgentEventMessage)
	if full.Mentioned || full.Message.PlainText != "plain" {
		t.Fatal("incorrect full-channel routing")
	}
	barrier(t, longer)
	msg.SenderKind = protocol.SenderKindAgent
	dispatch("@ops @ops-agent")
	msg.SenderKind = protocol.SenderKindSystem
	dispatch("@ops @ops-agent")
	barrier(t, ops)
	barrier(t, longer)
	msg.SenderKind = protocol.SenderKindHuman
	msg.ConversationID = f.group(b.Agent.ID)
	f.exec("UPDATE conversations SET kind='agent_dm', direct_key=$2 WHERE id=$1", msg.ConversationID, "agent_dm:"+f.owner.String()+":"+b.Agent.ID.String())
	dispatch("direct")
	dm := receive[protocol.EventMessagePayload](t, longer, protocol.AgentEventMessage)
	if dm.Mentioned || dm.ContextMessages == nil || len(dm.ContextMessages) != 0 {
		t.Fatal("direct chat context was not isolated")
	}
	barrier(t, ops)
}

func markdown(text string) protocol.MessageBlocks {
	return protocol.MessageBlocks{{Value: protocol.MarkdownBlock{ID: "md", Text: text}}}
}

func TestAgentMessageIdempotencyAndMembership(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, false)
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	req := protocol.MessageSendPayload{ConversationID: f.group(), ClientMsgID: "client-1", Blocks: markdown("部署")}
	send(t, conn, protocol.AgentMessageSend, req)
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "not_a_member" {
		t.Fatal("nonmember could send")
	}
	req.ConversationID = conv
	req.ReplyToMessageID = new(uuid.New())
	send(t, conn, protocol.AgentMessageSend, req)
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "invalid_reply" {
		t.Fatal("accepted cross-conversation reply")
	}
	req.ReplyToMessageID = nil
	send(t, conn, protocol.AgentMessageSend, req)
	send(t, conn, protocol.AgentMessageSend, req)
	got := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
	if got.Seq != 1 || got.SenderKind != protocol.SenderKindAgent || valueOr(got.SenderID, uuid.Nil) != a.Agent.ID ||
		got.PlainText != "部署" || got.Status != protocol.MessageStatusFinal {
		t.Fatal("wrong message after rollback or retry")
	}
	barrier(t, conn)
	assertQuiet(t, events)
	for _, bad := range []struct {
		kind string
		body any
	}{
		{protocol.AgentMessageSend, protocol.MessageSendPayload{ConversationID: conv, ClientMsgID: "a", Blocks: protocol.MessageBlocks{}}},
		{protocol.AgentMessageSend, map[string]any{"conversation_id": conv, "client_msg_id": "a", "blocks": []any{map[string]any{"type": "markdown", "id": "md"}}}},
		{protocol.AgentMessageSend, protocol.MessageSendPayload{ConversationID: conv, ClientMsgID: "forged", Blocks: protocol.MessageBlocks{{Value: protocol.ActionCardBlock{
			ID: "f", ApprovalID: uuid.New(), Title: "forged", RiskLevel: protocol.RiskLevelHigh, Status: protocol.ApprovalStatusApproved,
		}}}}},
		{protocol.AgentHello, map[string]any{}},
		{protocol.AgentHello, map[string]any{"capabilities": map[string]any{"commands": []any{map[string]any{"name": "x"}}}}},
		{protocol.AgentHello, map[string]any{"capabilities": map[string]any{"streaming": nil}}},
		{protocol.AgentPing, map[string]any{"extra": "unexpected"}},
		{protocol.AgentWelcome, protocol.AgentWelcomePayload{AgentID: a.Agent.ID}},
		{protocol.AgentAuth, protocol.AgentAuthPayload{Token: a.Token}},
	} {
		send(t, conn, bad.kind, bad.body)
		if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "invalid_payload" {
			t.Fatalf("accepted invalid %s", bad.kind)
		}
	}
	if seq := queryOne[int64](f, "SELECT last_seq FROM conversations WHERE id=$1", conv); seq != 1 {
		t.Fatalf("incorrect seq %d", seq)
	}
	assertQuiet(t, events)
}

func TestStreamLifecycleAndDisconnect(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, true)
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	start := protocol.StreamStartPayload{StreamID: "s1", ConversationID: conv}
	send(t, conn, protocol.AgentStreamStart, start)
	send(t, conn, protocol.AgentStreamStart, start)
	first := event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
	if first.Seq != 1 || first.SenderID != a.Agent.ID || first.ConversationID != conv || first.SenderKind != protocol.ActorKindAgent {
		t.Fatal("bad stream start")
	}
	m := queryOne[protocol.Message](f, "SELECT to_jsonb(m) FROM messages m WHERE id=$1", first.MessageID)
	if m.Status != protocol.MessageStatusStreaming || len(m.Blocks) != 0 || m.Blocks == nil || valueOr(m.ClientMsgID, "") != "stream:s1" {
		t.Fatal("invalid stream placeholder")
	}
	send(t, conn, protocol.AgentStreamDelta, protocol.StreamAppendMarkdown{Op: "append_markdown", StreamID: "s1", ConversationID: conv, BlockID: "md", Delta: "片段"})
	appendEvent := event[protocol.MessageStreamDeltaPayload](t, events, protocol.ClientMessageStreamDelta)
	md, ok := appendEvent.Value.(*protocol.MessageStreamAppendMarkdown)
	if !ok || md.MessageID != m.ID || md.Delta != "片段" || md.BlockID != "md" || md.ConversationID != conv {
		t.Fatal("append delta mismatch")
	}
	thinking := protocol.RichBlock{Value: protocol.ThinkingBlock{ID: "t", Summary: "完成", Collapsed: new(false)}}
	send(t, conn, protocol.AgentStreamDelta, protocol.StreamUpsertBlock{Op: "upsert_block", StreamID: "s1", ConversationID: conv, BlockID: "t", Block: thinking})
	upsert := event[protocol.MessageStreamDeltaPayload](t, events, protocol.ClientMessageStreamDelta)
	block, ok := upsert.Value.(*protocol.MessageStreamUpsertBlock)
	if !ok || block.MessageID != m.ID || block.ConversationID != conv || block.BlockID != "t" || block.Block.Value.(*protocol.ThinkingBlock).Summary != "完成" {
		t.Fatal("upsert mismatch")
	}
	end := protocol.StreamEndPayload{StreamID: "s1", ConversationID: conv, Status: protocol.StreamStatusFinal, PlainText: "片段", Blocks: append(markdown("片段"), thinking)}
	send(t, conn, protocol.AgentStreamEnd, end)
	final := event[protocol.MessageStreamEndPayload](t, events, protocol.ClientMessageStreamEnd)
	persisted := queryOne[protocol.Message](f, "SELECT to_jsonb(m) FROM messages m WHERE id=$1", m.ID)
	if final.MessageID != m.ID || final.Status != protocol.StreamStatusFinal || final.PlainText != "片段" || len(final.Blocks) != 2 ||
		persisted.Status != protocol.MessageStatusFinal || persisted.PlainText != "片段" || len(persisted.Blocks) != 2 {
		t.Fatal("stream did not finalize")
	}
	send(t, conn, protocol.AgentStreamStart, start)
	send(t, conn, protocol.AgentStreamEnd, end)
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "stream_not_active" {
		t.Fatal("completed stream resurrected")
	}
	assertQuiet(t, events)
	start.StreamID = "s2"
	send(t, conn, protocol.AgentStreamStart, start)
	second := event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
	if second.Seq != 2 {
		t.Fatal("duplicate start consumed a sequence number")
	}
	other := f.group(a.Agent.ID)
	otherEvents := f.subscribe(convTopic(other))
	start.ConversationID = other
	send(t, conn, protocol.AgentStreamStart, start)
	parallel := event[protocol.MessageStreamStartPayload](t, otherEvents, protocol.ClientMessageStreamStart)
	send(t, conn, protocol.AgentStreamEnd, protocol.StreamEndPayload{StreamID: "s2", ConversationID: other, Status: protocol.StreamStatusFailed, Blocks: markdown("error"), PlainText: "error"})
	explicit := event[protocol.MessageStreamEndPayload](t, otherEvents, protocol.ClientMessageStreamEnd)
	if explicit.MessageID != parallel.MessageID || explicit.Status != protocol.StreamStatusFailed || explicit.PlainText != "error" {
		t.Fatal("stream IDs leaked across conversations")
	}
	must(t, conn.CloseNow())
	failed := event[protocol.MessageStreamEndPayload](t, events, protocol.ClientMessageStreamEnd)
	if failed.Status != protocol.StreamStatusFailed || failed.MessageID != second.MessageID || failed.Blocks == nil ||
		queryOne[string](f, "SELECT status FROM messages WHERE id=$1", second.MessageID) != "failed" {
		t.Fatal("abandoned stream did not fail")
	}
	assertQuiet(t, otherEvents)
}

func actionCard(t *testing.T, m protocol.Message) *protocol.ActionCardBlock {
	t.Helper()
	if !hasApprovalCard(m) {
		t.Fatal("expected a single approval card")
	}
	return m.Blocks[0].Value.(*protocol.ActionCardBlock)
}

func TestApprovalEndToEnd(t *testing.T) {
	f := setup(t)
	a, b := f.create("ops"), f.create("other")
	conn, observer := f.connect(a, false), f.connect(b, true)
	conv := f.group(a.Agent.ID, b.Agent.ID)
	events := f.subscribe(convTopic(conv))
	req := protocol.ApprovalRequestPayload{
		ConversationID: conv, ClientMsgID: "approval-1", Title: "重载配置", Description: new("演示"),
		RiskLevel: new(protocol.RiskLevelHigh), Target: new("节点 1"), DiffPreview: new("a → b"),
		ApproveLabel: new("确认"), RejectLabel: new("取消"), ExpiresAt: new(time.Now().Add(time.Hour)),
		Payload: map[string]any{"private": "sensitive-canary", "op": map[string]any{"id": json.Number("9007199254740993"), "field": nil}},
	}
	send(t, conn, protocol.AgentApprovalRequest, req)
	send(t, conn, protocol.AgentApprovalRequest, req)
	msg := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
	barrier(t, conn)
	assertQuiet(t, events)
	card := actionCard(t, msg)
	if msg.Status != protocol.MessageStatusFinal || msg.Seq != 1 || card.Status != protocol.ApprovalStatusPending ||
		card.RiskLevel != protocol.RiskLevelHigh || valueOr(card.ApproveLabel, "") != "确认" ||
		queryOne[int](f, "SELECT count(*) FROM agent_approvals WHERE message_id=$1 AND status='pending' AND payload->>'private'='sensitive-canary'", msg.ID) != 1 {
		t.Fatal("approval was not created atomically and idempotently")
	}
	if queryOne[bool](f, "SELECT blocks::text LIKE '%sensitive-canary%' FROM messages WHERE id=$1", msg.ID) {
		t.Fatal("private approval payload stored in a public message")
	}
	id := card.ApprovalID
	path := "approvals/" + id.String() + "/decide"
	const approve = `{"decision":"approved"}`
	f.request(f.owner, "POST", path, `{"decision":"pending"}`, 400)
	f.request(f.other, "POST", path, approve, 403)
	// A same-ID actor with the wrong kind is not a human member.
	f.exec(`INSERT INTO conversation_members (conversation_id,actor_kind,actor_id) VALUES ($1,'agent',$2)`, conv, f.other)
	f.request(f.other, "POST", path, approve, 403)
	assertQuiet(t, events)
	data := f.request(f.owner, "POST", path, approve, 200)
	if bytes.Contains(data, []byte("sensitive-canary")) {
		t.Fatal("REST leaked private payload")
	}
	result := fromJSON[protocol.ApprovalResponse](t, data).Approval
	if result.Status != protocol.ApprovalStatusApproved || result.ID != id || result.DecidedAt == nil ||
		valueOr(result.DecidedBy, uuid.Nil) != f.owner {
		t.Fatal("invalid REST decision")
	}
	// event[...] decodes strictly into the public DTO (unknown payload fields fail).
	update := event[protocol.ApprovalUpdatedPayload](t, events, protocol.ClientApprovalUpdated).Approval
	if update.ID != id || update.Status != result.Status || update.MessageID != msg.ID || valueOr(update.DecidedBy, uuid.Nil) != f.owner {
		t.Fatal("invalid public event")
	}
	decided := receive[protocol.EventApprovalDecidedPayload](t, conn, protocol.AgentEventApprovalDecided)
	if decided.ApprovalID != id || decided.DecidedBy != f.owner || decided.Decision != protocol.ApprovalDecisionApproved ||
		decided.Payload["private"] != "sensitive-canary" || decided.Payload["op"].(map[string]any)["id"] != json.Number("9007199254740993") {
		t.Fatal("private decision callback did not preserve original payload")
	}
	if stored := actionCard(t, queryOne[protocol.Message](f, "SELECT to_jsonb(m) FROM messages m WHERE id=$1", msg.ID)); stored.Status != protocol.ApprovalStatusApproved || valueOr(stored.DiffPreview, "") != "a → b" {
		t.Fatal("card status not synchronized")
	}
	if n := queryOne[int](f, `SELECT count(*) FROM audit_logs WHERE actor_kind='human' AND actor_id=$1 AND target_id=$2
        AND action='approval.approved' AND ip_address<>'' AND metadata='{}'::jsonb`, f.owner, id.String()); n != 1 {
		t.Fatal("decision was not audited")
	}
	again := fromJSON[protocol.APIError](t, f.request(f.owner, "POST", path, `{"decision":"rejected"}`, 409))
	if again.Error.Code != "approval_already_decided" {
		t.Fatal("missing repeat-decision error")
	}
	barrier(t, conn)
	barrier(t, observer)
	assertQuiet(t, events)
}

func TestExpiryAndAgentDeletion(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, true)
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	req := protocol.ApprovalRequestPayload{ConversationID: conv, ClientMsgID: "expired", Title: "review", ExpiresAt: new(time.Now().Add(-time.Minute))}
	send(t, conn, protocol.AgentApprovalRequest, req)
	msg := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
	id := actionCard(t, msg).ApprovalID
	path := "approvals/" + id.String() + "/decide"
	f.request(f.other, "POST", path, `{"decision":"approved"}`, 403)
	assertQuiet(t, events)
	for range 2 {
		res := fromJSON[protocol.APIError](t, f.request(f.owner, "POST", path, `{"decision":"approved"}`, 409))
		if res.Error.Code != "approval_expired" {
			t.Fatalf("wrong expiration error: %s", res.Error.Code)
		}
	}
	expired := event[protocol.ApprovalUpdatedPayload](t, events, protocol.ClientApprovalUpdated).Approval
	if expired.Status != protocol.ApprovalStatusExpired || expired.DecidedAt != nil || expired.DecidedBy != nil ||
		queryOne[string](f, "SELECT status FROM agent_approvals WHERE id=$1", id) != "expired" ||
		queryOne[string](f, "SELECT blocks->0->>'status' FROM messages WHERE id=$1", msg.ID) != "expired" {
		t.Fatal("expiration not committed")
	}
	barrier(t, conn)
	assertQuiet(t, events)
	req.ClientMsgID = "pending"
	req.ExpiresAt = nil
	send(t, conn, protocol.AgentApprovalRequest, req)
	pending := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
	f.request(f.owner, "DELETE", "agents/"+a.Agent.ID.String(), "", 200)
	kicked(t, conn, "deleted")
	removed := event[protocol.ApprovalUpdatedPayload](t, events, protocol.ClientApprovalUpdated).Approval
	if removed.MessageID != pending.ID || removed.Status != protocol.ApprovalStatusExpired ||
		queryOne[int](f, "SELECT count(*) FROM agent_approvals WHERE agent_id=$1", a.Agent.ID) != 0 ||
		queryOne[int](f, "SELECT count(*) FROM conversation_members WHERE actor_kind='agent' AND actor_id=$1", a.Agent.ID) != 0 ||
		queryOne[int](f, "SELECT count(*) FROM messages WHERE conversation_id=$1 AND blocks->0->>'status'='expired'", conv) != 2 {
		t.Fatal("deletion left orphaned data or removed message history")
	}
}

func TestConcurrentApprovalRetriesAndDecisions(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, true)
	conv := f.group(a.Agent.ID)
	f.exec(`INSERT INTO conversation_members(conversation_id,actor_kind,actor_id) VALUES ($1,'human',$2)`, conv, f.other)
	events := f.subscribe(convTopic(conv))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	const n = 12
	var wg sync.WaitGroup
	var msgs [n]protocol.Message
	var errs [n]error
	req := protocol.ApprovalRequestPayload{ConversationID: conv, ClientMsgID: "retry", Title: "test"}
	// Separate services cannot rely on the in-process broadcast order lock.
	// PostgreSQL must still deduplicate the same key across writers.
	for i := range n {
		wg.Go(func() { msgs[i], errs[i] = NewService(f.pool, f.gw.events).CreateApprovalMessage(ctx, a.Agent.ID, req) })
	}
	wg.Wait()
	for i, err := range errs {
		must(t, err)
		if msgs[i].ID != msgs[0].ID || msgs[i].Seq != 1 {
			t.Fatal("retry allocated another message")
		}
	}
	original := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
	assertQuiet(t, events)
	id := actionCard(t, original).ApprovalID
	var results [n]protocol.Approval
	for i := range n {
		wg.Go(func() {
			actor, decision := f.owner, protocol.ApprovalDecisionApproved
			if i%2 != 0 {
				actor, decision = f.other, protocol.ApprovalDecisionRejected
			}
			results[i], errs[i] = f.gw.DecideApproval(ctx, actor, id, decision, "127.0.0.1")
		})
	}
	wg.Wait()
	wins := 0
	var winner protocol.Approval
	for i, err := range errs {
		if err == nil {
			wins++
			winner = results[i]
		} else if !errors.Is(err, errDecided) {
			t.Fatal(err)
		}
	}
	if wins != 1 || queryOne[int](f, "SELECT count(*) FROM audit_logs WHERE target_id=$1", id.String()) != 1 ||
		queryOne[int](f, "SELECT last_seq FROM conversations WHERE id=$1", conv) != 1 {
		t.Fatal("approval was not exactly-once")
	}
	public := event[protocol.ApprovalUpdatedPayload](t, events, protocol.ClientApprovalUpdated).Approval
	private := receive[protocol.EventApprovalDecidedPayload](t, conn, protocol.AgentEventApprovalDecided)
	if winner.Status != public.Status || protocol.ApprovalStatus(private.Decision) != winner.Status ||
		private.DecidedBy != valueOr(winner.DecidedBy, uuid.Nil) || private.Payload == nil {
		t.Fatal("concurrent decision results disagree")
	}
	assertQuiet(t, events)
	barrier(t, conn)
}

func TestGatewayCloseFailsStreamsAndStopsUnauthenticatedSockets(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	presence := f.subscribe("presence")
	silent := f.dial("", 101)
	conn := f.connect(a, true)
	event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated)
	for _, stream := range []string{"one", "two"} {
		send(t, conn, protocol.AgentStreamStart, protocol.StreamStartPayload{StreamID: stream, ConversationID: conv})
		event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
	}
	f.gw.Close()
	f.gw.Close()
	if f.gw.OnlineAgentCount() != 0 || event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated).Online {
		t.Fatal("shutdown did not remove the session")
	}
	for range 2 {
		if end := event[protocol.MessageStreamEndPayload](t, events, protocol.ClientMessageStreamEnd); end.Status != protocol.StreamStatusFailed {
			t.Fatal("shutdown did not mark all active streams failed")
		}
	}
	if queryOne[int](f, "SELECT count(*) FROM messages WHERE status='failed' AND conversation_id=$1", conv) != 2 {
		t.Fatal("streams still pending")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	for _, ws := range []*websocket.Conn{silent, conn} {
		if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
			t.Fatalf("socket did not close: %v", err)
		}
	}
	f.dial("", 503)
}

func TestApprovalAndRotationRollback(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, true)
	ctx := t.Context()
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	// An unencodable private value fails the approval insert after the
	// tentative message has been created. Neither is allowed to commit.
	req := protocol.ApprovalRequestPayload{ConversationID: conv, ClientMsgID: "atomic", Title: "approve", Payload: map[string]any{"bad": make(chan int)}}
	if _, err := f.gw.CreateApprovalMessage(ctx, a.Agent.ID, req); err == nil {
		t.Fatal("expected private payload failure")
	}
	if queryOne[int](f, "SELECT last_seq FROM conversations WHERE id=$1", conv) != 0 ||
		queryOne[int](f, "SELECT count(*) FROM messages WHERE conversation_id=$1", conv) != 0 {
		t.Fatal("partial approval committed")
	}
	assertQuiet(t, events)
	req.Payload = nil
	msg, err := f.gw.CreateApprovalMessage(ctx, a.Agent.ID, req)
	must(t, err)
	event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated)
	id := actionCard(t, msg).ApprovalID
	// PostgreSQL TEXT cannot store a NUL. Fail the last (audit) statement
	// without altering any schema or mocking the transaction.
	const badIP = "bad\x00ip"
	if _, err := f.gw.DecideApproval(ctx, f.owner, id, protocol.ApprovalDecisionApproved, badIP); err == nil {
		t.Fatal("expected audit failure")
	}
	if queryOne[string](f, "SELECT status FROM agent_approvals WHERE id=$1", id) != "pending" ||
		queryOne[string](f, "SELECT blocks->0->>'status' FROM messages WHERE id=$1", msg.ID) != "pending" {
		t.Fatal("unaudited decision committed")
	}
	if rotated, err := f.gw.RotateToken(ctx, f.owner, a.Agent.ID, badIP); err == nil || rotated.Token != "" {
		t.Fatal("unaudited token issued")
	}
	if _, err := f.gw.AuthenticateToken(ctx, a.Token); err != nil {
		t.Fatal("rollback invalidated old credentials")
	}
	barrier(t, conn)
	assertQuiet(t, events)
}

func TestMembershipRevokedDuringStream(t *testing.T) {
	f := setup(t)
	a := f.create("ops")
	conn := f.connect(a, false)
	conv := f.group(a.Agent.ID)
	events := f.subscribe(convTopic(conv))
	start := protocol.StreamStartPayload{ConversationID: conv, StreamID: "stream-1"}
	send(t, conn, protocol.AgentStreamStart, start)
	original := event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
	send(t, conn, protocol.AgentStreamStart, protocol.StreamStartPayload{ConversationID: conv, StreamID: "stream-2"})
	other := event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
	f.exec("DELETE FROM conversation_members WHERE actor_id=$1 AND conversation_id=$2", a.Agent.ID, conv)
	send(t, conn, protocol.AgentStreamDelta, protocol.StreamAppendMarkdown{
		Op: "append_markdown", ConversationID: conv, StreamID: start.StreamID, BlockID: "md", Delta: "not allowed",
	})
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "not_a_member" {
		t.Fatal("removed Agent could still stream")
	}
	if end := event[protocol.MessageStreamEndPayload](t, events, protocol.ClientMessageStreamEnd); end.Status != protocol.StreamStatusFailed || end.MessageID != original.MessageID {
		t.Fatal("removed Agent left a pending stream")
	}
	send(t, conn, protocol.AgentStreamEnd, protocol.StreamEndPayload{
		ConversationID: conv, StreamID: "stream-2", Status: protocol.StreamStatusFinal,
		Blocks: markdown("denied"), PlainText: "denied",
	})
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "not_a_member" {
		t.Fatal("removed Agent could still finalize a stream")
	}
	if end := event[protocol.MessageStreamEndPayload](t, events, protocol.ClientMessageStreamEnd); end.Status != protocol.StreamStatusFailed || end.MessageID != other.MessageID || end.PlainText != "" {
		t.Fatal("revoked Agent persisted an unauthorized end frame")
	}
	send(t, conn, protocol.AgentStreamStart, start)
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "not_a_member" {
		t.Fatal("removed Agent could still start")
	}
	send(t, conn, protocol.AgentApprovalRequest, protocol.ApprovalRequestPayload{ConversationID: conv, ClientMsgID: "approval", Title: "denied"})
	if receive[protocol.ErrorDetail](t, conn, protocol.AgentError).Code != "not_a_member" {
		t.Fatal("removed Agent could request approval")
	}
	assertQuiet(t, events)
	f.exec("UPDATE agents SET status='revoked' WHERE id=$1", a.Agent.ID)
	f.gw.AgentRevoked(t.Context(), a.Agent.ID, "revoked")
	kicked(t, conn, "revoked")
	f.dial(a.Token, 401)
	path := "agents/" + a.Agent.ID.String()
	f.request(f.owner, "PATCH", path, `{"status":"active"}`, 409)
	f.request(f.owner, "POST", path+"/rotate-token", "", 409)
}

func TestConcurrentAgentAnnouncements(t *testing.T) {
	f := setup(t)
	const writers, rounds = 6, 6
	ids := make([]uuid.UUID, writers)
	sockets := make([]*websocket.Conn, writers)
	for i := range writers {
		a := f.create(fmt.Sprintf("ops-%d", i))
		ids[i] = a.Agent.ID
		sockets[i] = f.connect(a, i%2 == 0)
	}
	conv := f.group(ids...)
	events := f.subscribe("conv:" + conv.String())
	for i := range rounds {
		key := fmt.Sprintf("shared-key-%d", i)
		for j, conn := range sockets {
			switch j % 3 {
			case 0:
				send(t, conn, protocol.AgentMessageSend, protocol.MessageSendPayload{ConversationID: conv, ClientMsgID: key, Blocks: markdown("msg")})
			case 1:
				send(t, conn, protocol.AgentApprovalRequest, protocol.ApprovalRequestPayload{ConversationID: conv, ClientMsgID: key, Title: "review"})
			case 2:
				send(t, conn, protocol.AgentStreamStart, protocol.StreamStartPayload{ConversationID: conv, StreamID: key})
			}
		}
	}
	for _, conn := range sockets {
		barrier(t, conn)
	}
	for i := range writers * rounds {
		select {
		case data := <-events:
			env := fromJSON[protocol.Envelope](t, data)
			payload, err := env.DecodeServerToClient()
			must(t, err)
			var seq int64
			switch v := payload.(type) {
			case *protocol.MessageCreatedPayload:
				seq = v.Message.Seq
			case *protocol.MessageStreamStartPayload:
				seq = v.Seq
			default:
				t.Fatalf("unexpected announcement %q", env.Type)
			}
			if seq != int64(i+1) {
				t.Fatalf("announcement %d arrived in position %d", seq, i+1)
			}
		default:
			t.Fatal("missing Agent announcement after ping barrier")
		}
	}
	assertQuiet(t, events)
	if queryOne[int](f, "SELECT count(DISTINCT seq) FROM messages WHERE conversation_id=$1", conv) != writers*rounds ||
		queryOne[int](f, "SELECT last_seq FROM conversations WHERE id=$1", conv) != writers*rounds {
		t.Fatal("mismatched persisted sequence")
	}
}

func TestFirstFrameAuthenticationDeadline(t *testing.T) {
	f := setup(t)
	presence := f.subscribe("presence")
	invalid := f.dial("", 101)
	send(t, invalid, protocol.AgentAuth, protocol.AgentAuthPayload{Token: "hjm_ag_" + strings.Repeat("0", 64)})
	if receive[protocol.ErrorDetail](t, invalid, protocol.AgentError).Code != "invalid_agent_token" {
		t.Fatal("missing authentication rejection")
	}
	must(t, invalid.CloseNow())
	started := time.Now()
	silent := f.dial("", 101)
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	if _, _, err := silent.Read(ctx); err == nil || ctx.Err() != nil || time.Since(started) < 4500*time.Millisecond {
		t.Fatalf("silent connection did not close at the authentication deadline: %v", err)
	}
	if f.gw.OnlineAgentCount() != 0 {
		t.Fatal("unauthenticated Agent became visible")
	}
	assertQuiet(t, presence)
}
