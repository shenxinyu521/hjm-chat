package service_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func setup(t *testing.T, hooks service.Hooks) (*service.Services, *pgxpool.Pool, bus.EventBus, config.Config) {
	t.Helper()
	pool := storetest.Pool(t)
	events := bus.NewMemoryBus()
	t.Cleanup(func() {
		if err := events.Close(); err != nil {
			t.Error(err)
		}
	})
	cfg := config.Config{JWTSecret: strings.Repeat("t", 32), RefreshTokenTTL: 24 * time.Hour, BootstrapAdminEmail: "Admin@example.invalid"}
	return service.New(store.New(pool), cfg, events, hooks), pool, events, cfg
}

func registration(name string) protocol.RegisterRequest {
	return protocol.RegisterRequest{Username: new(name), Email: name + "@example.invalid", Password: "local test password", DisplayName: name, DeviceName: new("workstation")}
}

func TestRegistrationCredentialsAndRefresh(t *testing.T) {
	s, pool, _, cfg := setup(t, service.Hooks{})
	ctx := t.Context()
	req := registration("first")
	first, err := s.Auth.Register(ctx, req)
	if err != nil || first.User.Role != protocol.RoleOwner {
		t.Fatalf("first owner: %v, %v", first.User.Role, err)
	}
	var phc, digest string
	var expiry time.Time
	err = pool.QueryRow(ctx, `SELECT u.password_hash,r.token_hash,r.expires_at FROM users u
        JOIN refresh_sessions r ON u.id=r.user_id WHERE u.id=$1`, first.User.ID).Scan(&phc, &digest, &expiry)
	if err != nil || !strings.HasPrefix(phc, "$argon2id$v=19$") || strings.Contains(phc, req.Password) ||
		digest != fmt.Sprintf("%x", sha256.Sum256([]byte(first.RefreshToken))) || time.Until(expiry) < 23*time.Hour {
		t.Fatalf("invalid credential storage or TTL: %v", err)
	}
	token, err := jwt.Parse(first.AccessToken, func(*jwt.Token) (any, error) { return []byte(cfg.JWTSecret), nil }, jwt.WithValidMethods([]string{"HS256"}))
	if err != nil || !token.Valid {
		t.Fatalf("invalid JWT: %v", err)
	}
	claims := token.Claims.(jwt.MapClaims)
	if claims["sub"] != first.User.ID.String() || claims["role"] != "owner" || claims["exp"].(float64)-claims["iat"].(float64) != 900 ||
		first.ExpiresAt.Unix() != int64(claims["exp"].(float64)) {
		t.Fatal("JWT claims disagree with session")
	}
	if _, err := s.Auth.Authenticate(ctx, first.AccessToken); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Auth.Authenticate(ctx, first.AccessToken+"bad"); !errors.Is(err, service.ErrUnauthorized) {
		t.Fatal("accepted malformed token")
	}
	for _, tc := range []struct {
		name   string
		method jwt.SigningMethod
		issued time.Time
		omit   string
	}{
		{"expired", jwt.SigningMethodHS256, time.Now().Add(-time.Hour), ""},
		{"future", jwt.SigningMethodHS256, time.Now().Add(time.Hour), ""},
		{"wrong method", jwt.SigningMethodHS512, time.Now(), ""},
		{"missing expiration", jwt.SigningMethodHS256, time.Now(), "exp"},
		{"missing issued-at", jwt.SigningMethodHS256, time.Now(), "iat"},
		{"missing role", jwt.SigningMethodHS256, time.Now(), "role"},
		{"missing session", jwt.SigningMethodHS256, time.Now(), "jti"},
	} {
		altered := jwt.MapClaims{"sub": claims["sub"], "jti": claims["jti"], "role": claims["role"],
			"iat": tc.issued.Unix(), "exp": tc.issued.Add(15 * time.Minute).Unix()}
		delete(altered, tc.omit)
		raw, err := jwt.NewWithClaims(tc.method, altered).SignedString([]byte(cfg.JWTSecret))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Auth.Authenticate(ctx, raw); !errors.Is(err, service.ErrUnauthorized) {
			t.Fatalf("invalid JWT accepted: %s", tc.name)
		}
	}
	for _, id := range []string{"FIRST", strings.ToUpper(req.Email)} {
		login, err := s.Auth.Login(ctx, protocol.LoginRequest{Identifier: id, Password: req.Password})
		if err != nil || login.User.ID != first.User.ID {
			t.Fatalf("login %s: %v", id, err)
		}
	}
	if _, err := s.Auth.Login(ctx, protocol.LoginRequest{Identifier: req.Email, Password: "bad"}); !errors.Is(err, service.ErrCredentials) {
		t.Fatalf("wrong password: %v", err)
	}
	admin, err := s.Auth.Register(ctx, registration("admin"))
	if err != nil || admin.User.Role != protocol.RoleOwner {
		t.Fatalf("bootstrap email: %v", err)
	}
	var salted bool
	if err := pool.QueryRow(ctx, "SELECT password_hash<>$1 FROM users WHERE id=$2", phc, admin.User.ID).Scan(&salted); err != nil || !salted {
		t.Fatal("password salts were not independent")
	}
	const workers = 12
	type rotation struct {
		session protocol.AuthResponse
		err     error
	}
	results := make(chan rotation, workers)
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			rotated, err := s.Auth.Refresh(ctx, protocol.RefreshRequest{RefreshToken: first.RefreshToken})
			results <- rotation{rotated, err}
		})
	}
	wg.Wait()
	close(results)
	var next protocol.AuthResponse
	successes := 0
	for r := range results {
		if r.err == nil {
			successes++
			next = r.session
		} else if !errors.Is(r.err, store.ErrSession) {
			t.Fatal(r.err)
		}
	}
	if successes != 1 || next.RefreshToken == first.RefreshToken || next.AccessToken == first.AccessToken {
		t.Fatalf("rotation winners: %d", successes)
	}
	if _, err := s.Auth.Refresh(ctx, protocol.RefreshRequest{RefreshToken: first.RefreshToken}); !errors.Is(err, store.ErrSession) {
		t.Fatalf("old token reuse: %v", err)
	}
	if _, err := s.Auth.Authenticate(ctx, first.AccessToken); !errors.Is(err, store.ErrSession) {
		t.Fatalf("old session accepted: %v", err)
	}
	session, err := s.Auth.Authenticate(ctx, next.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	var device string
	if err := pool.QueryRow(ctx, "SELECT device_name FROM refresh_sessions WHERE id=$1", session.ID).Scan(&device); err != nil || device != "workstation" {
		t.Fatalf("device lost: %q %v", device, err)
	}
	for range 2 {
		if err := s.Auth.Logout(ctx, protocol.LogoutRequest{RefreshToken: next.RefreshToken}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Auth.Refresh(ctx, protocol.RefreshRequest{RefreshToken: next.RefreshToken}); !errors.Is(err, store.ErrSession) {
		t.Fatal("logout did not revoke refresh token")
	}
}

func TestInviteOnlyAndAudit(t *testing.T) {
	s, pool, _, _ := setup(t, service.Hooks{})
	ctx := t.Context()
	first, err := s.Auth.Register(ctx, registration("owner"))
	if err != nil {
		t.Fatal(err)
	}
	actor := service.AdminActor{ID: first.User.ID, IP: "127.0.0.1"}
	mode := protocol.RegistrationSetting{Mode: protocol.RegistrationModeInviteOnly}
	settings, err := s.UpdateSettings(ctx, actor, protocol.UpdateSettingsRequest{RegistrationMode: mode})
	if err != nil || settings.RegistrationMode != mode {
		t.Fatalf("settings: %+v %v", settings, err)
	}
	req := registration("member")
	if _, err := s.Auth.Register(ctx, req); !errors.Is(err, store.ErrInvite) {
		t.Fatalf("missing invite: %v", err)
	}
	expired, err := s.CreateInvite(ctx, actor, protocol.CreateInviteRequest{ExpiresAt: new(time.Now().Add(-time.Hour))})
	if err != nil {
		t.Fatal(err)
	}
	req.InviteCode = &expired.Code
	if _, err := s.Auth.Register(ctx, req); !errors.Is(err, store.ErrInvite) {
		t.Fatalf("expired invite: %v", err)
	}
	fresh, err := s.CreateInvite(ctx, actor, protocol.CreateInviteRequest{})
	if err != nil {
		t.Fatal(err)
	}
	req.InviteCode = &fresh.Code
	req.Username = new(first.User.Username)
	if _, err := s.Auth.Register(ctx, req); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("duplicate user: %v", err)
	}
	req.Username = new("member")
	member, err := s.Auth.Register(ctx, req)
	if err != nil || member.User.Role != protocol.RoleMember {
		t.Fatalf("join: %v %v", member.User.Role, err)
	}
	another := registration("second")
	another.InviteCode = &fresh.Code
	if _, err := s.Auth.Register(ctx, another); !errors.Is(err, store.ErrInvite) {
		t.Fatalf("exhausted invite: %v", err)
	}
	invites, err := s.AdminInvites(ctx, actor, protocol.AdminListInvitesQuery{})
	if err != nil || invites.Total != 2 || len(invites.Invites) != 2 || invites.Invites[0].UsedCount != 1 || invites.Invites[1].UsedCount != 0 {
		t.Fatalf("invite accounting: %+v %v", invites, err)
	}
	if _, err := s.AdminUsers(ctx, service.AdminActor{ID: member.User.ID}, protocol.AdminListUsersQuery{}); !errors.Is(err, service.ErrForbidden) {
		t.Fatalf("member bypassed RBAC: %v", err)
	}
	if _, err := s.SetUserStatus(ctx, actor, actor.ID, protocol.UserStatusSuspended); !errors.Is(err, store.ErrLastOwner) {
		t.Fatalf("last owner: %v", err)
	}
	if _, err := s.SetUserStatus(ctx, actor, member.User.ID, protocol.UserStatusSuspended); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Auth.Authenticate(ctx, member.AccessToken); err == nil {
		t.Fatal("suspended access token remained valid")
	}
	if _, err := s.Auth.Refresh(ctx, protocol.RefreshRequest{RefreshToken: member.RefreshToken}); err == nil {
		t.Fatal("suspended refresh token remained valid")
	}
	logs, err := s.AuditLogs(ctx, actor, protocol.AdminListAuditLogsQuery{Action: new("admin.user.suspend"), ActorID: &actor.ID})
	if err != nil || logs.Total != 1 || len(logs.Logs) != 1 || logs.Logs[0].TargetID != member.User.ID.String() || logs.Logs[0].IPAddress != actor.IP {
		t.Fatalf("wrong audit: %+v %v", logs, err)
	}
	// A database-level audit failure must leave the mutation unapplied.
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ADD CONSTRAINT test_denied_action CHECK(action <> 'admin.user.activate')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetUserStatus(ctx, actor, member.User.ID, protocol.UserStatusActive); err == nil {
		t.Fatal("mutation succeeded without audit")
	}
	users, err := s.AdminUsers(ctx, actor, protocol.AdminListUsersQuery{Status: new(protocol.UserStatusSuspended)})
	if err != nil || users.Total != 1 || len(users.Users) != 1 || users.Users[0].ID != member.User.ID {
		t.Fatalf("audit rollback: %+v %v", users, err)
	}
}

func TestMessageAndModerationHooks(t *testing.T) {
	messages := make(chan protocol.Message, 3)
	revoked := make(chan uuid.UUID, 1)
	s, pool, events, _ := setup(t, service.Hooks{
		MessageCreated: func(_ context.Context, m protocol.Message) { messages <- m },
		AgentRevoked: func(_ context.Context, id uuid.UUID, reason string) {
			if reason != "" {
				revoked <- id
			}
		},
	})
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	user := storetest.User(t, pool, "owner")
	if _, err := pool.Exec(ctx, "UPDATE users SET role='owner' WHERE id=$1", user); err != nil {
		t.Fatal(err)
	}
	agentID := storetest.Agent(t, pool, user)
	dm, err := s.Direct(ctx, user, protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: agentID})
	if err != nil {
		t.Fatal(err)
	}
	ch, stop, err := events.Subscribe(ctx, "conv:"+dm.ID.String())
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	p := protocol.MessageSendPayload{ConversationID: dm.ID, ClientMsgID: "x", Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "msg", Text: "hey"}}}}
	m, err := s.Messages.Send(ctx, user, p)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-messages:
		if got.ID != m.ID {
			t.Fatal("wrong hook message")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if len(ch) != 1 {
		t.Fatal("missing message.created")
	}
	if _, err := s.Messages.Send(ctx, user, p); err != nil || len(ch) != 1 {
		t.Fatalf("replayed message: %v", err)
	}
	a, err := s.RevokeAgent(ctx, service.AdminActor{ID: user}, agentID)
	if err != nil || a.Status != protocol.AgentStatusRevoked {
		t.Fatalf("revoke: %+v %v", a, err)
	}
	select {
	case id := <-revoked:
		if id != agentID {
			t.Fatal("wrong agent")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := s.Direct(ctx, user, protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: agentID}); err == nil {
		t.Fatal("revoked agent accepted")
	}
	if len(messages) != 0 {
		t.Fatal("idempotent retry triggered agent")
	}
}
