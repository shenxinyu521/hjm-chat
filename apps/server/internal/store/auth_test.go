package store_test

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestRefreshRollbackExpiryAndSessionBinding(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	alice, bob := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bobby")
	session := func() store.NewSession {
		return store.NewSession{ID: uuid.New(), TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)}
	}
	original := session()
	if _, err := s.Login(ctx, alice, original); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SessionUser(ctx, bob, original.ID); !errors.Is(err, store.ErrSession) {
		t.Fatalf("session bound to wrong user: %v", err)
	}
	// Force the INSERT of the replacement to fail after the old row has
	// been revoked. Both statements must roll back as one operation.
	collision := session()
	collision.ID = original.ID
	if _, err := s.RotateSession(ctx, original.TokenHash, collision); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("collision: %v", err)
	}
	if _, err := s.SessionUser(ctx, alice, original.ID); err != nil {
		t.Fatalf("failed rotation revoked original session: %v", err)
	}
	replacement := session()
	if _, err := s.RotateSession(ctx, original.TokenHash, replacement); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE refresh_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", replacement.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RotateSession(ctx, replacement.TokenHash, session()); !errors.Is(err, store.ErrSession) {
		t.Fatalf("expired token refreshed: %v", err)
	}
	if _, err := s.SessionUser(ctx, alice, replacement.ID); !errors.Is(err, store.ErrSession) {
		t.Fatalf("expired session authenticated: %v", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE users SET status='suspended' WHERE id=$1", alice); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Login(ctx, alice, session()); !errors.Is(err, store.ErrSuspended) {
		t.Fatalf("suspended login: %v", err)
	}
}
