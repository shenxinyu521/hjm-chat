//go:build hap_stage2

package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/httpapi"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	imstore "github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

func TestStage2Binding(t *testing.T) {
	pool := testPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	events := bus.NewMemoryBus()
	defer func() { must(t, events.Close()) }()
	agents := NewService(pool, events)
	gateway := NewGateway(agents)
	defer gateway.Close()
	cfg := config.Config{JWTSecret: uuid.NewString(), RefreshTokenTTL: time.Hour}
	im := service.New(imstore.New(pool), cfg, events, service.Hooks{
		MessageCreated: gateway.DispatchMessage, AgentRevoked: gateway.AgentRevoked,
		OnlineAgents: gateway, ApprovalDecider: gateway,
	})
	clients := ws.NewClient(im, cfg.CORSAllowedOrigins)
	defer clients.Close()
	server := httptest.NewServer(httpapi.NewRouter(httpapi.RouterOptions{
		DB: pool, AllowedOrigins: cfg.CORSAllowedOrigins, Services: im, ClientWS: clients,
		MountAgentRoutes: NewHTTPHandler(agents).MountRoutes, AgentWSHandler: gateway,
	}))
	defer server.Close()
	var access string
	post := func(path string, body any, want int) []byte {
		t.Helper()
		data, err := json.Marshal(body)
		must(t, err)
		req, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/api/v1/"+path, bytes.NewReader(data))
		must(t, err)
		req.Header.Set("Content-Type", "application/json")
		if access != "" {
			req.Header.Set("Authorization", "Bearer "+access)
		}
		res, err := server.Client().Do(req)
		must(t, err)
		b, err := io.ReadAll(res.Body)
		must(t, err)
		must(t, res.Body.Close())
		if res.StatusCode != want {
			t.Fatalf("unexpected HTTP %d: %s", res.StatusCode, path)
		}
		return b
	}
	auth := fromJSON[protocol.AuthResponse](t, post("auth/register", protocol.RegisterRequest{
		Username: new("owner01"), Email: "owner01@example.invalid", DisplayName: "Owner", Password: uuid.NewString(),
	}, 201))
	access = auth.AccessToken
	a := fromJSON[protocol.AgentTokenResponse](t, post("agents", protocol.CreateAgentRequest{Handle: "ops", DisplayName: "ops"}, 201))
	dm := fromJSON[protocol.ConversationResponse](t, post("conversations/agent-dm", protocol.CreateAgentDMRequest{AgentID: a.Agent.ID}, 200))
	f := &fixture{t: t, server: server, pool: pool, gw: gateway}
	conn := f.connect(a, false)
	human, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/client", nil)
	must(t, err)
	defer func() { must(t, human.CloseNow()) }()
	next := func(kind string) any {
		t.Helper()
		for {
			_, data, err := human.Read(ctx)
			must(t, err)
			env := fromJSON[protocol.Envelope](t, data)
			payload, err := env.DecodeServerToClient()
			must(t, err)
			if env.Type == kind {
				return payload
			}
			if env.Type != protocol.ClientPresenceUpdated {
				t.Fatalf("wanted %s received %s", kind, env.Type)
			}
		}
	}
	send(t, human, protocol.ClientAuth, protocol.AuthPayload{AccessToken: access})
	online := next(protocol.ClientAuthOk).(*protocol.AuthOkPayload).OnlineAgents
	if !slices.Contains(online, a.Agent.ID) {
		t.Fatal("Agent missing from IM snapshot")
	}
	send(t, human, protocol.ClientMessageSend, protocol.MessageSendPayload{
		ConversationID: dm.Conversation.ID, ClientMsgID: "test", Blocks: markdown("approve"),
	})
	ack := next(protocol.ClientMessageAck).(*protocol.MessageAckPayload)
	next(protocol.ClientMessageCreated)
	notice := receive[protocol.EventMessagePayload](t, conn, protocol.AgentEventMessage)
	if notice.Message.ID != ack.MessageID || notice.Mentioned {
		t.Fatal("wrong direct dispatch")
	}
	send(t, conn, protocol.AgentApprovalRequest, protocol.ApprovalRequestPayload{
		ConversationID: dm.Conversation.ID, ClientMsgID: "approve", Title: "test", Payload: map[string]any{"internal": "original"},
	})
	created := next(protocol.ClientMessageCreated).(*protocol.MessageCreatedPayload)
	id := actionCard(t, created.Message).ApprovalID
	send(t, human, protocol.ClientApprovalDecide, protocol.ApprovalDecidePayload{ApprovalID: id, Decision: protocol.ApprovalDecisionApproved})
	approved := next(protocol.ClientApprovalUpdated).(*protocol.ApprovalUpdatedPayload)
	private := receive[protocol.EventApprovalDecidedPayload](t, conn, protocol.AgentEventApprovalDecided)
	if approved.Approval.ID != id || private.Payload["internal"] != "original" || private.DecidedBy != auth.User.ID {
		t.Fatal("approval bridge failed")
	}
	post("admin/agents/"+a.Agent.ID.String()+"/revoke", nil, 200)
	kicked(t, conn, "revoked")
}
