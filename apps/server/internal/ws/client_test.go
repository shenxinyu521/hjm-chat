package ws_test

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

type fixture struct {
	s      *service.Services
	h      *ws.Client
	events bus.EventBus
	url    string
}

func setup(t *testing.T, hooks service.Hooks) fixture {
	t.Helper()
	pool := storetest.Pool(t)
	events := bus.NewMemoryBus()
	t.Cleanup(func() {
		if err := events.Close(); err != nil {
			t.Error(err)
		}
	})
	cfg := config.Config{JWTSecret: strings.Repeat("w", 32), RefreshTokenTTL: time.Hour}
	s := service.New(store.New(pool), cfg, events, hooks)
	h := ws.NewClient(s, []string{"tauri://localhost"})
	mux := http.NewServeMux()
	mux.Handle("/ws/client", h)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	t.Cleanup(h.Close)
	return fixture{s, h, events, "ws" + strings.TrimPrefix(server.URL, "http") + "/ws/client"}
}

func (f fixture) user(t *testing.T, name string) protocol.AuthResponse {
	t.Helper()
	user, err := f.s.Auth.Register(t.Context(), protocol.RegisterRequest{Username: new(name), Email: name + "@example.invalid", Password: "test", DisplayName: name})
	if err != nil {
		t.Fatal(err)
	}
	return user
}

func (f fixture) dial(t *testing.T) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	socket, _, err := websocket.Dial(ctx, f.url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"tauri://localhost"}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := socket.CloseNow(); err != nil && !errors.Is(err, net.ErrClosed) {
			t.Error(err)
		}
	})
	return socket
}

func send(t *testing.T, c *websocket.Conn, kind, reqID string, payload any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(protocol.Envelope{Type: kind, TS: time.Now().UTC(), ReqID: reqID, Payload: raw})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(t.Context(), websocket.MessageText, data); err != nil {
		t.Fatal(err)
	}
}

func next(t *testing.T, c *websocket.Conn, kind, reqID string) any {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	for {
		typ, raw, err := c.Read(ctx)
		if err != nil || typ != websocket.MessageText {
			t.Fatalf("waiting for %s: %v", kind, err)
		}
		var frame protocol.Envelope
		if err := json.Unmarshal(raw, &frame); err != nil || frame.TS.IsZero() {
			t.Fatalf("bad envelope %s: %v", raw, err)
		}
		payload, err := frame.DecodeServerToClient()
		if err != nil {
			t.Fatal(err)
		}
		if frame.Type == protocol.ClientPresenceUpdated && kind != frame.Type {
			continue
		}
		if frame.Type != kind || frame.ReqID != reqID {
			t.Fatalf("want %s/%q, got %s", kind, reqID, raw)
		}
		return payload
	}
}

func (f fixture) connect(t *testing.T, u protocol.AuthResponse) *websocket.Conn {
	t.Helper()
	c := f.dial(t)
	send(t, c, protocol.ClientAuth, "auth-1", protocol.AuthPayload{AccessToken: u.AccessToken})
	ok := next(t, c, protocol.ClientAuthOk, "auth-1").(*protocol.AuthOkPayload)
	if ok.User.ID != u.User.ID || ok.OnlineAgents == nil {
		t.Fatalf("wrong auth.ok: %+v", ok)
	}
	return c
}

func expectClose(t *testing.T, c *websocket.Conn, code websocket.StatusCode) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		_, data, err := c.Read(ctx)
		if err == nil {
			var frame protocol.Envelope
			if e := json.Unmarshal(data, &frame); e == nil && frame.Type == protocol.ClientPresenceUpdated {
				continue
			}
			t.Fatalf("expected close but received %s", data)
		}
		if websocket.CloseStatus(err) != code {
			t.Fatalf("want close %d, got %v", code, err)
		}
		return
	}
}

func TestFirstFrameDeadlineAndRejection(t *testing.T) {
	f := setup(t, service.Hooks{})
	for _, tc := range []struct {
		kind    string
		payload any
	}{
		{protocol.ClientPing, protocol.EmptyPayload{}},
		{protocol.ClientAuth, protocol.AuthPayload{AccessToken: "bad"}},
	} {
		c := f.dial(t)
		send(t, c, tc.kind, "rejected", tc.payload)
		if detail := next(t, c, protocol.ClientError, "rejected").(*protocol.ErrorDetail); detail.Code != "unauthorized" {
			t.Fatalf("auth error: %+v", detail)
		}
		expectClose(t, c, websocket.StatusPolicyViolation)
	}
	if socket, response, err := websocket.Dial(t.Context(), f.url, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {"https://untrusted.invalid"}},
	}); err == nil || socket != nil || response == nil || response.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin dial: %v", err)
	}
	start := time.Now()
	silent := f.dial(t)
	detail := next(t, silent, protocol.ClientError, "").(*protocol.ErrorDetail)
	if detail.Code != "auth_timeout" || time.Since(start) < 4800*time.Millisecond {
		t.Fatalf("auth timeout after %s: %+v", time.Since(start), detail)
	}
	expectClose(t, silent, websocket.StatusPolicyViolation)
	if f.h.OnlineConnectionCount() != 0 {
		t.Fatal("unauthenticated connection counted")
	}
}

func textMessage(id uuid.UUID, key string) protocol.MessageSendPayload {
	return protocol.MessageSendPayload{ConversationID: id, ClientMsgID: key, Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "text", Text: key}}}}
}

func TestSendReadTypingAndOfflineSync(t *testing.T) {
	f := setup(t, service.Hooks{})
	alice, bob := f.user(t, "alice"), f.user(t, "bobby")
	chat, err := f.s.Direct(t.Context(), alice.User.ID, protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: bob.User.ID})
	if err != nil {
		t.Fatal(err)
	}
	a := f.connect(t, alice)
	send(t, a, protocol.ClientPing, "heartbeat", protocol.EmptyPayload{})
	next(t, a, protocol.ClientPong, "heartbeat")
	b := f.connect(t, bob)
	if f.h.OnlineConnectionCount() != 2 {
		t.Fatalf("online: %d", f.h.OnlineConnectionCount())
	}
	presence := next(t, a, protocol.ClientPresenceUpdated, "").(*protocol.PresenceUpdatedPayload)
	if presence.ActorID == alice.User.ID {
		presence = next(t, a, protocol.ClientPresenceUpdated, "").(*protocol.PresenceUpdatedPayload)
	}
	if presence.ActorID != bob.User.ID || !presence.Online || presence.ActorKind != protocol.ActorKindHuman {
		t.Fatalf("online: %+v", presence)
	}

	p := textMessage(chat.ID, "first")
	send(t, a, protocol.ClientMessageSend, "send-1", p)
	ack := next(t, a, protocol.ClientMessageAck, "send-1").(*protocol.MessageAckPayload)
	if ack.Seq != 1 || ack.ConversationID != chat.ID || ack.ClientMsgID != p.ClientMsgID {
		t.Fatalf("ack: %+v", ack)
	}
	for _, peer := range []*websocket.Conn{a, b} {
		created := next(t, peer, protocol.ClientMessageCreated, "").(*protocol.MessageCreatedPayload)
		if created.Message.ID != ack.MessageID || created.Message.PlainText != "first" || created.Message.Seq != 1 {
			t.Fatalf("created: %+v", created)
		}
	}
	send(t, a, protocol.ClientMessageSend, "retry", p)
	if retry := next(t, a, protocol.ClientMessageAck, "retry").(*protocol.MessageAckPayload); *retry != *ack {
		t.Fatal("retry changed acknowledgement")
	}
	send(t, b, protocol.ClientConversationRead, "read", protocol.ConversationReadPayload{ConversationID: chat.ID, ReadSeq: 1})
	for _, peer := range []*websocket.Conn{a, b} {
		read := next(t, peer, protocol.ClientConversationReadUpdated, "").(*protocol.ConversationReadUpdatedPayload)
		if read.ReadSeq != 1 || read.ActorID != bob.User.ID || read.ConversationID != chat.ID {
			t.Fatalf("read: %+v", read)
		}
	}
	for _, typing := range []bool{true, true, false} {
		send(t, a, protocol.ClientTypingUpdate, "", protocol.TypingUpdatePayload{ConversationID: chat.ID, IsTyping: typing})
	}
	for _, typing := range []bool{true, false} {
		got := next(t, b, protocol.ClientTypingUpdated, "").(*protocol.TypingUpdatedPayload)
		if got.ActorID != alice.User.ID || got.IsTyping != typing {
			t.Fatalf("typing: %+v", got)
		}
		next(t, a, protocol.ClientTypingUpdated, "")
	}
	if err := b.Close(websocket.StatusNormalClosure, "offline"); err != nil {
		t.Fatal(err)
	}
	offline := next(t, a, protocol.ClientPresenceUpdated, "").(*protocol.PresenceUpdatedPayload)
	if offline.ActorID != bob.User.ID || offline.Online || f.h.OnlineConnectionCount() != 1 {
		t.Fatalf("offline: %+v", offline)
	}
	for _, key := range []string{"second", "third"} {
		if _, err := f.s.Messages.Send(t.Context(), alice.User.ID, textMessage(chat.ID, key)); err != nil {
			t.Fatal(err)
		}
		next(t, a, protocol.ClientMessageCreated, "")
	}
	b = f.connect(t, bob)
	for seq := int64(2); seq <= 3; seq++ {
		send(t, b, protocol.ClientConversationSync, "sync", protocol.ConversationSyncPayload{ConversationID: chat.ID, AfterSeq: seq - 1, Limit: 1})
		result := next(t, b, protocol.ClientConversationSyncResult, "sync").(*protocol.ConversationSyncResultPayload)
		if len(result.Messages) != 1 || result.Messages[0].Seq != seq || result.HasMore != (seq == 2) || result.ConversationID != chat.ID {
			t.Fatalf("sync: %+v", result)
		}
	}
	send(t, b, protocol.ClientApprovalDecide, "review", protocol.ApprovalDecidePayload{ApprovalID: uuid.New(), Decision: protocol.ApprovalDecisionApproved})
	if e := next(t, b, protocol.ClientError, "review").(*protocol.ErrorDetail); e.Code != "not_configured" {
		t.Fatalf("missing decider: %+v", e)
	}
}

type onlineAgents []uuid.UUID

func (ids onlineAgents) OnlineAgentIDs() []uuid.UUID { return ids }

type decision struct {
	user, id uuid.UUID
	value    protocol.ApprovalDecision
	ip       string
}
type decider chan decision

func (d decider) DecideApproval(_ context.Context, user, id uuid.UUID, value protocol.ApprovalDecision, ip string) (protocol.Approval, error) {
	d <- decision{user, id, value, ip}
	return protocol.Approval{}, nil
}

func TestMembershipChangesAgentEventsAndDisconnect(t *testing.T) {
	ids := onlineAgents{uuid.New()}
	decisions := make(decider, 1)
	f := setup(t, service.Hooks{OnlineAgents: ids, ApprovalDecider: decisions})
	owner, guest := f.user(t, "owner"), f.user(t, "guest")
	c := f.dial(t)
	send(t, c, protocol.ClientAuth, "", protocol.AuthPayload{AccessToken: guest.AccessToken})
	ok := next(t, c, protocol.ClientAuthOk, "").(*protocol.AuthOkPayload)
	if len(ok.OnlineAgents) != 1 || ok.OnlineAgents[0] != ids[0] {
		t.Fatalf("online agents: %+v", ok)
	}
	guestActor := protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: guest.User.ID}
	group, err := f.s.CreateGroup(t.Context(), owner.User.ID, protocol.CreateGroupRequest{Title: "Test", Members: []protocol.Actor{guestActor}})
	if err != nil {
		t.Fatal(err)
	}
	f.h.NotifyMembershipChanged(guest.User.ID)
	delta := protocol.MessageStreamDeltaPayload{Value: protocol.MessageStreamAppendMarkdown{
		MessageID: uuid.New(), ConversationID: group.ID, BlockID: "reply", Delta: "delta",
	}}
	data, err := service.EncodeFrame(protocol.ClientMessageStreamDelta, "", delta)
	if err != nil {
		t.Fatal(err)
	}
	topic := "conv:" + group.ID.String()
	if err := f.events.Publish(t.Context(), topic, data); err != nil {
		t.Fatal(err)
	}
	next(t, c, protocol.ClientMessageStreamDelta, "")
	approval := protocol.ApprovalDecidePayload{ApprovalID: uuid.New(), Decision: protocol.ApprovalDecisionRejected}
	send(t, c, protocol.ClientApprovalDecide, "decide", approval)
	select {
	case got := <-decisions:
		if got.user != guest.User.ID || got.id != approval.ApprovalID || got.value != approval.Decision || got.ip != "127.0.0.1" {
			t.Fatalf("decision: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("decider not called")
	}
	if err := f.s.RemoveMember(t.Context(), owner.User.ID, group.ID, guestActor); err != nil {
		t.Fatal(err)
	}
	f.h.NotifyMembershipChanged(guest.User.ID)
	if err := f.events.Publish(t.Context(), topic, data); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		kind    string
		payload any
	}{
		{protocol.ClientConversationSync, protocol.ConversationSyncPayload{ConversationID: group.ID, Limit: 10}},
		{protocol.ClientMessageSend, textMessage(group.ID, "no")},
		{protocol.ClientConversationRead, protocol.ConversationReadPayload{ConversationID: group.ID, ReadSeq: 0}},
		{protocol.ClientTypingUpdate, protocol.TypingUpdatePayload{ConversationID: group.ID, IsTyping: true}},
	} {
		send(t, c, tc.kind, "denied", tc.payload)
		if e := next(t, c, protocol.ClientError, "denied").(*protocol.ErrorDetail); e.Code != "forbidden" {
			t.Fatalf("%s: %+v", tc.kind, e)
		}
	}
	send(t, c, protocol.ClientTypingUpdate, "bad", map[string]any{"conversation_id": group.ID})
	if e := next(t, c, protocol.ClientError, "bad").(*protocol.ErrorDetail); e.Code != "invalid_request" {
		t.Fatalf("missing boolean: %+v", e)
	}
	if err := f.events.Close(); err != nil {
		t.Fatal(err)
	}
	expectClose(t, c, websocket.StatusTryAgainLater)
}

func TestPresenceCountsDevicesAndDrainsOnShutdown(t *testing.T) {
	f := setup(t, service.Hooks{})
	u := f.user(t, "devices")
	events, stop, err := f.events.Subscribe(t.Context(), service.PresenceTopic)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	presence := func(online bool) {
		t.Helper()
		select {
		case raw := <-events:
			var env protocol.Envelope
			if err := json.Unmarshal(raw, &env); err != nil {
				t.Fatal(err)
			}
			var state protocol.PresenceUpdatedPayload
			if err := json.Unmarshal(env.Payload, &state); err != nil || env.Type != protocol.ClientPresenceUpdated ||
				state.ActorID != u.User.ID || state.Online != online || state.ActorKind != protocol.ActorKindHuman {
				t.Fatalf("expected online=%t, got %s", online, raw)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("missing presence transition")
		}
	}
	first := f.connect(t, u)
	presence(true)
	second := f.connect(t, u)
	if f.h.OnlineConnectionCount() != 2 {
		t.Fatal("two devices should count as two connections")
	}
	if err := first.Close(websocket.StatusNormalClosure, "close first"); err != nil {
		t.Fatal(err)
	}
	send(t, second, protocol.ClientPing, "second", protocol.EmptyPayload{})
	next(t, second, protocol.ClientPong, "second")
	if err := second.Close(websocket.StatusNormalClosure, "close second"); err != nil {
		t.Fatal(err)
	}
	presence(false)
	if f.h.OnlineConnectionCount() != 0 || len(events) != 0 {
		t.Fatal("duplicate presence transition")
	}
	for range 4 {
		c := f.connect(t, u)
		presence(true)
		if err := c.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
			t.Fatal(err)
		}
		presence(false)
	}
	ready := f.connect(t, u)
	presence(true)
	waiting := f.dial(t)
	done := make(chan struct{})
	go func() { f.h.Close(); close(done) }()
	expectClose(t, ready, websocket.StatusGoingAway)
	expectClose(t, waiting, websocket.StatusGoingAway)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("gateway did not drain")
	}
	presence(false)
	if f.h.OnlineConnectionCount() != 0 {
		t.Fatal("gateway leaked connections after shutdown")
	}
}
