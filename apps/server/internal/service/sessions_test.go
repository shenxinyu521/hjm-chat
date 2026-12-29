package service_test

import (
	"errors"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

func TestLegacyTokenDeviceBindingAndExpiry(t *testing.T) {
	s, pool, _, cfg := setup(t, service.Hooks{})
	ctx := t.Context()
	user, err := s.Auth.Register(ctx, registration("legacy"))
	if err != nil {
		t.Fatal(err)
	}
	session, err := s.Auth.Authenticate(ctx, user.AccessToken)
	if err != nil || session.SessionID == uuid.Nil {
		t.Fatalf("no session ID: %v", err)
	}
	token, err := jwt.Parse(user.AccessToken, func(*jwt.Token) (any, error) { return []byte(cfg.JWTSecret), nil }, jwt.WithValidMethods([]string{"HS256"}))
	if err != nil {
		t.Fatal(err)
	}
	claims := token.Claims.(jwt.MapClaims)
	if claims["sid"] != session.SessionID.String() || claims["jti"] != session.ID.String() {
		t.Fatal("missing session claims")
	}
	sign := func() string {
		t.Helper()
		raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(cfg.JWTSecret))
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	for _, bad := range []string{"", "not-a-session", uuid.Nil.String(), uuid.NewString()} {
		claims["sid"] = bad
		if _, err := s.Auth.Authenticate(ctx, sign()); !errors.Is(err, service.ErrUnauthorized) {
			t.Fatalf("accepted bad sid %q: %v", bad, err)
		}
	}
	delete(claims, "sid")
	legacy := sign()
	prior, err := s.Auth.Authenticate(ctx, legacy)
	if err != nil || prior.SessionID != session.SessionID {
		t.Fatalf("legacy binding: %v", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE refresh_sessions SET expires_at=clock_timestamp() WHERE id=$1", session.SessionID); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{legacy, user.AccessToken} {
		if _, err := s.Auth.Authenticate(ctx, raw); !errors.Is(err, service.ErrUnauthorized) {
			t.Fatalf("expired session accepted: %v", err)
		}
	}
	sessions, err := s.Auth.ListSessions(ctx, user.User.ID, session.SessionID)
	if err != nil || sessions == nil || len(sessions) != 0 {
		t.Fatalf("expired session listed: %+v %v", sessions, err)
	}
}

func TestPasswordAndNumberRollback(t *testing.T) {
	s, pool, _, _ := setup(t, service.Hooks{})
	ctx := t.Context()
	owner, err := s.Auth.Register(ctx, registration("owner"))
	if err != nil {
		t.Fatal(err)
	}
	st := store.New(pool)
	user := owner.User
	hash, err := st.PasswordHash(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	device, err := s.Auth.Authenticate(ctx, owner.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	// A lost session must roll back even the already executed password UPDATE.
	if _, err := st.ChangePassword(ctx, user.ID, uuid.New(), hash, "discard"); !errors.Is(err, store.ErrSession) {
		t.Fatalf("device race: %v", err)
	}
	if got, err := st.PasswordHash(ctx, user.ID); err != nil || got != hash {
		t.Fatalf("failed password change committed: %v", err)
	}
	if err := s.Auth.ChangePassword(ctx, user.ID, device.SessionID, protocol.ChangePasswordRequest{CurrentPassword: registration("owner").Password, NewPassword: "another password"}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.LoginVerified(ctx, user.ID, store.NewSession{ID: uuid.New(), TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)}, hash); !errors.Is(err, store.ErrSession) {
		t.Fatalf("stale password verification opened new session: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE audit_logs ADD CONSTRAINT reject_assignment CHECK(action<>'admin.user.assign_chat_no')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AssignUserChatNo(ctx, service.AdminActor{ID: user.ID}, user.ID, "666666"); err == nil {
		t.Fatal("assignment without audit")
	}
	after, err := s.Auth.Authenticate(ctx, owner.AccessToken)
	if err != nil || after.User.ChatNo != user.ChatNo {
		t.Fatalf("unaudited assignment persisted: %s %v", after.User.ChatNo, err)
	}
}
