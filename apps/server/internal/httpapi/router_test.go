package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

type apiTest struct {
	t      *testing.T
	pool   *pgxpool.Pool
	server *httptest.Server
}

func newAPI(t *testing.T, configure func(*RouterOptions)) apiTest {
	t.Helper()
	pool := storetest.Pool(t)
	events := bus.NewMemoryBus()
	t.Cleanup(func() {
		if err := events.Close(); err != nil {
			t.Error(err)
		}
	})
	cfg := config.Config{JWTSecret: strings.Repeat("r", 32), RefreshTokenTTL: 24 * time.Hour, CORSAllowedOrigins: []string{"tauri://localhost"}}
	s := service.New(store.New(pool), cfg, events, service.Hooks{})
	client := ws.NewClient(s, cfg.CORSAllowedOrigins)
	t.Cleanup(client.Close)
	opts := RouterOptions{DB: pool, AllowedOrigins: cfg.CORSAllowedOrigins, Services: s, ClientWS: client}
	if configure != nil {
		configure(&opts)
	}
	server := httptest.NewServer(NewRouter(opts))
	t.Cleanup(server.Close)
	return apiTest{t, pool, server}
}

func (a apiTest) call(method, path, token string, in any, want int, out any) []byte {
	t := a.t
	t.Helper()
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(raw)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, a.server.URL+"/api/v1"+path, body)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := a.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(res.Body)
	if err = errors.Join(err, res.Body.Close()); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != want || !strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s: want %d, got %d %s", method, path, want, res.StatusCode, data)
	}
	if want >= 400 {
		var failure protocol.APIError
		if err := json.Unmarshal(data, &failure); err != nil || failure.Error.Code == "" || failure.Error.Message == "" {
			t.Fatalf("missing wire error: %s", data)
		}
	}
	if out != nil {
		d := json.NewDecoder(bytes.NewReader(data))
		d.DisallowUnknownFields()
		if err := d.Decode(out); err != nil {
			t.Fatalf("%s %s unexpected JSON: %v", method, path, err)
		}
	}
	if bytes.Contains(data, []byte("password_hash")) || bytes.Contains(data, []byte("token_hash")) {
		t.Fatal("private hash in response")
	}
	return data
}

func (a apiTest) register(name string) protocol.AuthResponse {
	a.t.Helper()
	var out protocol.AuthResponse
	a.call("POST", "/auth/register", "", protocol.RegisterRequest{
		Username: new(name), DisplayName: name, Email: name + "@example.invalid", Password: "password",
	}, 201, &out)
	if out.User.ID == uuid.Nil || out.RefreshToken == "" || out.AccessToken == "" {
		a.t.Fatal("empty session")
	}
	return out
}

func (a apiTest) socket(u protocol.AuthResponse) *websocket.Conn {
	t := a.t
	t.Helper()
	c, _, err := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(a.server.URL, "http")+"/ws/client", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := c.CloseNow(); err != nil && !errors.Is(err, net.ErrClosed) {
			t.Error(err)
		}
	})
	frame, err := service.EncodeFrame(protocol.ClientAuth, "", protocol.AuthPayload{AccessToken: u.AccessToken})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(t.Context(), websocket.MessageText, frame); err != nil {
		t.Fatal(err)
	}
	got, err := readSocket(t, c)
	if err != nil || got.Type != protocol.ClientAuthOk {
		t.Fatalf("socket auth: %s %v", got.Type, err)
	}
	return c
}

func readSocket(t *testing.T, c *websocket.Conn) (protocol.Envelope, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		_, raw, err := c.Read(ctx)
		if err != nil {
			return protocol.Envelope{}, err
		}
		var env protocol.Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatal(err)
		}
		if env.Type != protocol.ClientPresenceUpdated {
			return env, nil
		}
	}
}

func TestHTTPAuthFriendsAndConversations(t *testing.T) {
	api := newAPI(t, nil)
	api.call("POST", "/auth/register", "", protocol.RegisterRequest{
		Username: new("invalid"), Email: "me@local", Password: "test", DisplayName: "Invalid",
	}, 400, nil)
	alice, bob := api.register("alice"), api.register("bobby")
	var login, rotated protocol.AuthResponse
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: "ALICE", Password: "password"}, 200, &login)
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: login.RefreshToken}, 200, &rotated)
	api.call("GET", "/auth/me", login.AccessToken, nil, 401, nil)
	var me protocol.MeResponse
	api.call("GET", "/auth/me", rotated.AccessToken, nil, 200, &me)
	if me.User.ID != alice.User.ID {
		t.Fatal("wrong user")
	}
	api.call("POST", "/auth/logout", "", protocol.LogoutRequest{RefreshToken: rotated.RefreshToken}, 200, &protocol.AckResponse{})
	api.call("GET", "/auth/me", rotated.AccessToken, nil, 401, nil)
	a, b := alice.AccessToken, bob.AccessToken
	var matches protocol.SearchUsersResponse
	raw := api.call("GET", "/users/search?q=ObB", a, nil, 200, &matches)
	if len(matches.Users) != 1 || matches.Users[0].ID != bob.User.ID || bytes.Contains(raw, []byte("email")) {
		t.Fatalf("public users: %s", raw)
	}
	api.call("GET", "/users/search", a, nil, 400, nil)
	var friends protocol.ListFriendsResponse
	api.call("GET", "/friends", a, nil, 200, &friends)
	if friends.Friends == nil || len(friends.Friends) != 0 {
		t.Fatal("expected empty array")
	}
	var friendship protocol.FriendshipResponse
	for _, decision := range []string{"reject", "accept"} {
		api.call("POST", "/friends/requests", a, protocol.CreateFriendRequest{AddresseeID: bob.User.ID}, 201, &friendship)
		var inbound protocol.ListFriendRequestsResponse
		api.call("GET", "/friends/requests", b, nil, 200, &inbound)
		if len(inbound.Requests) != 1 || inbound.Requests[0].Friendship.ID != friendship.Friendship.ID {
			t.Fatal("friend request missing")
		}
		path := "/friends/requests/" + friendship.Friendship.ID.String() + "/" + decision
		api.call("POST", path, a, nil, 403, nil)
		api.call("POST", path, b, nil, 200, &friendship)
	}
	api.call("GET", "/friends", b, nil, 200, &friends)
	if len(friends.Friends) != 1 || friends.Friends[0].ID != alice.User.ID {
		t.Fatal("not friends")
	}
	// Open before DM creation: HTTP must install the new subscription.
	socket := api.socket(bob)
	var dm, again protocol.ConversationResponse
	api.call("POST", "/conversations/dm", a, protocol.CreateDMRequest{UserID: bob.User.ID}, 200, &dm)
	api.call("POST", "/conversations/dm", b, protocol.CreateDMRequest{UserID: alice.User.ID}, 200, &again)
	if again.Conversation.ID != dm.Conversation.ID || len(dm.Conversation.Members) != 2 {
		t.Fatal("wrong direct chat")
	}
	path := "/conversations/" + dm.Conversation.ID.String() + "/messages"
	payload := protocol.SendMessageRequest{ClientMsgID: "first", Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "b", Text: "Hello"}}}}
	var sent, retry protocol.MessageResponse
	api.call("POST", path, a, payload, 200, &sent)
	frame, err := readSocket(t, socket)
	var created protocol.MessageCreatedPayload
	if err != nil || frame.Type != protocol.ClientMessageCreated || json.Unmarshal(frame.Payload, &created) != nil || created.Message.ID != sent.Message.ID {
		t.Fatalf("REST to WS: %s %v", frame.Type, err)
	}
	api.call("POST", path, a, payload, 200, &retry)
	if retry.Message.ID != sent.Message.ID || retry.Message.Seq != 1 {
		t.Fatal("non-idempotent request")
	}
	payload.ClientMsgID = "second"
	payload.ReplyToMessageID = &sent.Message.ID
	payload.PlainText = new("preview")
	api.call("POST", path, b, payload, 200, &sent)
	var page protocol.ListMessagesResponse
	api.call("GET", path+"?after_seq=0&before_seq=3&limit=1", b, nil, 200, &page)
	if len(page.Messages) != 1 || page.Messages[0].PlainText != "Hello" || !page.HasMore {
		t.Fatalf("first page: %+v", page)
	}
	api.call("GET", path+"?after_seq=1&limit=1", a, nil, 200, &page)
	if len(page.Messages) != 1 || page.Messages[0].PlainText != "preview" || page.HasMore || page.Messages[0].ReplyToMessageID == nil {
		t.Fatalf("last page: %+v", page)
	}
	for _, query := range []string{"limit=0", "limit=101", "limit=1&limit=2", "after_seq=-1", "after_seq=9007199254740992", "before_seq=0", "limit=a", "extra=1"} {
		api.call("GET", path+"?"+query, b, nil, 400, nil)
	}
	agentID := storetest.Agent(t, api.pool, alice.User.ID)
	api.call("POST", "/conversations/agent-dm", a, protocol.CreateAgentDMRequest{AgentID: agentID}, 200, &protocol.ConversationResponse{})
	var group protocol.ConversationResponse
	api.call("POST", "/conversations/group", a, protocol.CreateGroupRequest{
		Title: "Team", Members: []protocol.Actor{{ActorKind: protocol.ActorKindAgent, ActorID: agentID}},
	}, 201, &group)
	members := "/conversations/" + group.Conversation.ID.String() + "/members"
	var added protocol.MembersResponse
	api.call("POST", members, a, protocol.AddMembersRequest{Members: []protocol.Actor{{ActorKind: protocol.ActorKindHuman, ActorID: bob.User.ID}}}, 200, &added)
	if len(added.Members) != 3 {
		t.Fatalf("members: %+v", added)
	}
	var policy protocol.MemberResponse
	api.call("PATCH", members+"/agent/"+agentID.String()+"/policy", a, protocol.UpdateAgentPolicyRequest{AgentContextPolicy: protocol.AgentContextPolicyFullChannel}, 200, &policy)
	if policy.Member.AgentContextPolicy != protocol.AgentContextPolicyFullChannel {
		t.Fatal("policy not applied")
	}
	api.call("DELETE", members+"/human/"+bob.User.ID.String(), b, nil, 200, &protocol.AckResponse{})
	api.call("GET", "/conversations/"+group.Conversation.ID.String()+"/messages", b, nil, 403, nil)
	var chats protocol.ListConversationsResponse
	api.call("GET", "/conversations", b, nil, 200, &chats)
	if len(chats.Conversations) != 1 || chats.Conversations[0].ID != dm.Conversation.ID {
		t.Fatalf("leaked conversation: %+v", chats)
	}
}

func TestAdminRBACFiltersAndAudit(t *testing.T) {
	api := newAPI(t, nil)
	owner, member := api.register("owner"), api.register("member")
	a, b := owner.AccessToken, member.AccessToken
	agentID := storetest.Agent(t, api.pool, owner.User.ID)
	revokePath := "/admin/agents/" + agentID.String() + "/revoke"
	statusPath := "/admin/users/" + member.User.ID.String() + "/status"
	for _, route := range []struct{ method, path string }{
		{"GET", "/admin/overview"}, {"GET", "/admin/users"}, {"PATCH", statusPath},
		{"POST", "/admin/invites"}, {"GET", "/admin/invites"}, {"GET", "/admin/agents"}, {"POST", revokePath},
		{"GET", "/admin/audit-logs"}, {"GET", "/admin/settings"}, {"PATCH", "/admin/settings"},
	} {
		api.call(route.method, route.path, "", nil, 401, nil)
		api.call(route.method, route.path, b, nil, 403, nil)
	}
	socket := api.socket(member)
	var overview protocol.AdminOverviewResponse
	api.call("GET", "/admin/overview", a, nil, 200, &overview)
	if overview.UserCount != 2 || overview.OnlineConnections != 1 || overview.OnlineAgents != 0 || overview.MessagesToday != 0 {
		t.Fatalf("overview: %+v", overview)
	}
	var users protocol.AdminListUsersResponse
	api.call("GET", "/admin/users?q=MEM&status=active&limit=1", a, nil, 200, &users)
	if users.Total != 1 || len(users.Users) != 1 || users.Users[0].ID != member.User.ID {
		t.Fatalf("user filter: %+v", users)
	}
	api.call("GET", "/admin/users?offset=2", a, nil, 200, &users)
	if users.Total != 2 || users.Users == nil || len(users.Users) != 0 {
		t.Fatalf("empty page: %+v", users)
	}
	api.call("GET", "/admin/users?status=invalid", a, nil, 400, nil)
	api.call("PATCH", "/admin/users/"+owner.User.ID.String()+"/status", a, protocol.UpdateUserStatusRequest{Status: protocol.UserStatusSuspended}, 409, nil)
	api.call("PATCH", statusPath, a, protocol.UpdateUserStatusRequest{Status: protocol.UserStatusSuspended}, 200, &protocol.UserResponse{})
	if _, err := readSocket(t, socket); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("suspended socket still connected: %v", err)
	}
	api.call("GET", "/auth/me", b, nil, 401, nil)
	api.call("PATCH", statusPath, a, protocol.UpdateUserStatusRequest{Status: protocol.UserStatusActive}, 200, &protocol.UserResponse{})
	api.call("GET", "/auth/me", b, nil, 401, nil)
	var invite protocol.InviteResponse
	api.call("POST", "/admin/invites", a, protocol.CreateInviteRequest{MaxUses: new(int64(2))}, 201, &invite)
	var invites protocol.AdminListInvitesResponse
	api.call("GET", "/admin/invites?offset=0&limit=10", a, nil, 200, &invites)
	if invites.Total != 1 || invites.Invites[0].Code != invite.Invite.Code || invites.Invites[0].MaxUses != 2 {
		t.Fatalf("invites: %+v", invites)
	}
	var agents protocol.AdminListAgentsResponse
	api.call("GET", "/admin/agents?status=active", a, nil, 200, &agents)
	if agents.Total != 1 || agents.Agents[0].ID != agentID {
		t.Fatal("active agent missing")
	}
	api.call("POST", revokePath, a, nil, 200, &protocol.AgentResponse{})
	api.call("GET", "/admin/agents?status=revoked", a, nil, 200, &agents)
	if agents.Total != 1 || agents.Agents[0].Status != protocol.AgentStatusRevoked {
		t.Fatal("revoked agent missing")
	}
	var settings protocol.SettingsResponse
	api.call("PATCH", "/admin/settings", a, protocol.UpdateSettingsRequest{RegistrationMode: protocol.RegistrationSetting{Mode: protocol.RegistrationModeInviteOnly}}, 200, &settings)
	api.call("GET", "/admin/settings", a, nil, 200, &settings)
	if settings.Settings.RegistrationMode.Mode != protocol.RegistrationModeInviteOnly {
		t.Fatal("settings not persisted")
	}
	var logs protocol.AdminListAuditLogsResponse
	raw := api.call("GET", "/admin/audit-logs?actor_id="+owner.User.ID.String()+"&limit=100", a, nil, 200, &logs)
	if bytes.Contains(raw, []byte(invite.Invite.Code)) {
		t.Fatal("audit leaked invite code")
	}
	actions := map[string]int{}
	for _, log := range logs.Logs {
		if log.ActorID == nil || *log.ActorID != owner.User.ID || log.IPAddress != "127.0.0.1" || log.Metadata == nil {
			t.Fatalf("audit identity: %+v", log)
		}
		actions[log.Action]++
	}
	for _, action := range []string{"admin.user.suspend", "admin.user.activate", "admin.invite.create", "admin.agent.revoke", "admin.settings.update", "admin.overview.read"} {
		if actions[action] != 1 {
			t.Fatalf("wrong audit counts: %v", actions)
		}
	}
	api.call("GET", "/admin/audit-logs?action=admin.agent.revoke&limit=1", a, nil, 200, &logs)
	if logs.Total != 1 || logs.Logs[0].TargetID != agentID.String() {
		t.Fatal("audit filter failed")
	}
	if _, err := api.pool.Exec(t.Context(), "UPDATE users SET role='admin' WHERE id=$1", owner.User.ID); err != nil {
		t.Fatal(err)
	}
	api.call("GET", "/admin/overview", a, nil, 200, nil)
	if _, err := api.pool.Exec(t.Context(), "UPDATE users SET role='member' WHERE id=$1", owner.User.ID); err != nil {
		t.Fatal(err)
	}
	api.call("GET", "/admin/overview", a, nil, 403, nil)
}

func TestAgentMountAndTimeoutSeparation(t *testing.T) {
	api := newAPI(t, func(opts *RouterOptions) {
		opts.MountAgentRoutes = func(r chi.Router, requireAuth func(http.Handler) http.Handler, userID func(context.Context) (uuid.UUID, bool)) {
			r.With(requireAuth).Get("/api/v1/agents", func(w http.ResponseWriter, r *http.Request) {
				deadline, ok := r.Context().Deadline()
				if !ok || time.Until(deadline) > 15*time.Second || time.Until(deadline) < 10*time.Second {
					t.Error("wrong REST deadline")
				}
				id, ok := userID(r.Context())
				role, hasRole := RoleFromContext(r.Context())
				if !ok || id == uuid.Nil || !hasRole || role != protocol.RoleOwner {
					t.Error("missing authenticated context")
				}
				if err := protocol.WriteJSON(w, 200, protocol.ListAgentsResponse{Agents: []protocol.Agent{}}); err != nil {
					t.Error(err)
				}
			})
		}
		opts.AgentWSHandler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, ok := r.Context().Deadline(); ok {
				t.Error("REST timeout applied to WebSocket")
			}
			w.WriteHeader(http.StatusNoContent)
		})
	})
	user := api.register("tester")
	api.call("GET", "/agents", "", nil, 401, nil)
	api.call("GET", "/agents", user.AccessToken, nil, 200, &protocol.ListAgentsResponse{})
	resp, err := api.server.Client().Get(api.server.URL + "/ws/agent")
	if err != nil {
		t.Fatal(err)
	}
	if err := resp.Body.Close(); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("agent WS hook: %d", resp.StatusCode)
	}
}
