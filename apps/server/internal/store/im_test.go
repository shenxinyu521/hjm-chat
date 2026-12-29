package store_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestConcurrentBootstrapInvitesAndLastOwner(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	const count = 16
	type registrationResult struct {
		user protocol.User
		err  error
	}
	registerBatch := func(prefix string, code *string) []protocol.User {
		t.Helper()
		start := make(chan struct{})
		results := make(chan registrationResult, count)
		var wg sync.WaitGroup
		for i := range count {
			wg.Go(func() {
				name := fmt.Sprintf("%s_%d", prefix, i)
				<-start
				user, err := s.Register(ctx, store.Registration{Username: name, Email: name + "@example.invalid", DisplayName: name, PasswordHash: "fixture", InviteCode: code},
					store.NewSession{ID: uuid.New(), TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)})
				results <- registrationResult{user, err}
			})
		}
		close(start)
		wg.Wait()
		close(results)
		var users []protocol.User
		for r := range results {
			if r.err == nil {
				users = append(users, r.user)
			} else if !errors.Is(r.err, store.ErrInvite) {
				t.Fatal(r.err)
			}
		}
		return users
	}
	if _, err := pool.Exec(ctx, `UPDATE system_settings SET value='{"mode":"invite_only"}' WHERE key='registration_mode'`); err != nil {
		t.Fatal(err)
	}
	users := registerBatch("bootstrap", nil)
	if len(users) != 1 || users[0].Role != protocol.RoleOwner {
		t.Fatalf("bootstrap returned %d users", len(users))
	}
	owner := store.AdminActor{ID: users[0].ID}
	code, err := s.CreateInvite(ctx, owner, uuid.NewString(), protocol.CreateInviteRequest{MaxUses: new(int64(3))})
	if err != nil {
		t.Fatal(err)
	}
	users = registerBatch("invited", &code.Code)
	if len(users) != 3 {
		t.Fatalf("expected 3 invite winners, got %d", len(users))
	}
	if _, err := pool.Exec(ctx, "UPDATE users SET role='owner' WHERE id=$1", users[0].ID); err != nil {
		t.Fatal(err)
	}
	admin := store.AdminActor{ID: users[1].ID}
	if _, err := pool.Exec(ctx, "UPDATE users SET role='admin' WHERE id=$1", admin.ID); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for _, id := range []uuid.UUID{owner.ID, users[0].ID} {
		go func() {
			_, err := s.SetUserStatus(ctx, admin, id, protocol.UserStatusSuspended)
			results <- err
		}()
	}
	a, b := <-results, <-results
	if !(a == nil && errors.Is(b, store.ErrLastOwner) || b == nil && errors.Is(a, store.ErrLastOwner)) {
		t.Fatalf("concurrent owner suspensions: %v, %v", a, b)
	}
}

func TestFriendshipPairAndDecisions(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	a, b, c := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob"), storetest.User(t, pool, "carol")
	ctx := t.Context()
	if _, err := s.RequestFriend(ctx, a, a); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("self-request: %v", err)
	}
	f, err := s.RequestFriend(ctx, a, b)
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]uuid.UUID{{a, b}, {b, a}} {
		if _, err := s.RequestFriend(ctx, pair[0], pair[1]); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("duplicate request: %v", err)
		}
		pending, err := s.FriendRequests(ctx, pair[0])
		if err != nil || len(pending) != 1 || pending[0].Requester.ID != a || pending[0].Addressee.ID != b || pending[0].Friendship.ID != f.ID {
			t.Fatalf("in/out pending: %+v %v", pending, err)
		}
	}
	for _, id := range []uuid.UUID{a, c} {
		if _, err := s.DecideFriend(ctx, id, f.ID, protocol.FriendshipStatusAccepted); !errors.Is(err, store.ErrForbidden) {
			t.Fatalf("outsider decided: %v", err)
		}
	}
	if _, err := s.DecideFriend(ctx, b, f.ID, protocol.FriendshipStatusRejected); err != nil {
		t.Fatal(err)
	}
	other, err := s.RequestFriend(ctx, b, a)
	if err != nil || other.ID == f.ID {
		t.Fatalf("request after rejection: %v", err)
	}
	if _, err := s.DecideFriend(ctx, a, other.ID, protocol.FriendshipStatusAccepted); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DecideFriend(ctx, a, other.ID, protocol.FriendshipStatusRejected); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("non-pending decision: %v", err)
	}
	for _, pair := range [][2]uuid.UUID{{a, b}, {b, a}} {
		friends, err := s.Friends(ctx, pair[0])
		if err != nil || len(friends) != 1 || friends[0].ID != pair[1] {
			t.Fatalf("friends: %+v %v", friends, err)
		}
	}
	matches, err := s.SearchUsers(ctx, b, "LiC")
	if err != nil || len(matches) != 1 || matches[0].ID != a {
		t.Fatalf("search: %+v %v", matches, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE friendships SET status='blocked' WHERE id=$1", other.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Direct(ctx, a, human(b)); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("blocked direct chat: %v", err)
	}
}

func TestDirectKeysGroupsAndMemberIsolation(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	a, b, c := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob"), storetest.User(t, pool, "carol")
	agent := protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: storetest.Agent(t, pool, a)}
	const n = 24
	type answer struct {
		c   protocol.Conversation
		err error
	}
	answers := make(chan answer, n)
	for i := range n {
		go func() {
			from, to := a, b
			if i%2 == 0 {
				from, to = to, from
			}
			dm, err := s.Direct(ctx, from, human(to))
			answers <- answer{dm, err}
		}()
	}
	key := "dm:" + min(a.String(), b.String()) + ":" + max(a.String(), b.String())
	var directID uuid.UUID
	for range n {
		result := <-answers
		dm := result.c
		if result.err != nil || len(dm.Members) != 2 || dm.DirectKey == nil || *dm.DirectKey != key ||
			directID != uuid.Nil && directID != dm.ID {
			t.Fatalf("duplicate direct chat: %+v %v", dm, result.err)
		}
		directID = dm.ID
	}
	if _, err := s.Direct(ctx, a, human(uuid.New())); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown user: %v", err)
	}
	adm, err := s.Direct(ctx, a, agent)
	if err != nil || adm.DirectKey == nil || *adm.DirectKey != "agent_dm:"+a.String()+":"+agent.ActorID.String() || len(adm.Members) != 2 {
		t.Fatalf("agent DM: %+v %v", adm, err)
	}
	if again, err := s.Direct(ctx, a, agent); err != nil || again.ID != adm.ID {
		t.Fatalf("agent DM retry: %v", err)
	}
	if _, err := s.AddMembers(ctx, directID, a, []protocol.Actor{human(c)}); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("modified DM: %v", err)
	}
	group, err := s.CreateGroup(ctx, a, protocol.CreateGroupRequest{Title: "Team", Members: []protocol.Actor{human(b), human(b), human(a), agent}})
	if err != nil || group.DirectKey != nil || len(group.Members) != 3 {
		t.Fatalf("group: %+v %v", group, err)
	}
	if _, err := s.AddMembers(ctx, group.ID, b, []protocol.Actor{human(c)}); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("non-admin add: %v", err)
	}
	if _, err := s.AddMembers(ctx, group.ID, a, []protocol.Actor{human(c), human(uuid.New())}); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("unknown actor: %v", err)
	}
	if err := s.CheckMember(ctx, group.ID, c); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("partial add: %v", err)
	}
	if _, err := s.AddMembers(ctx, group.ID, a, []protocol.Actor{human(c)}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateAgentPolicy(ctx, group.ID, b, agent.ActorID, protocol.AgentContextPolicyFullChannel); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("non-admin policy: %v", err)
	}
	member, err := s.UpdateAgentPolicy(ctx, group.ID, a, agent.ActorID, protocol.AgentContextPolicyFullChannel)
	if err != nil || member.AgentContextPolicy != protocol.AgentContextPolicyFullChannel {
		t.Fatalf("policy: %+v %v", member, err)
	}
	if err := s.RemoveMember(ctx, group.ID, b, human(c)); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("non-admin removal: %v", err)
	}
	if err := s.RemoveMember(ctx, group.ID, c, human(c)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SendMessage(ctx, c, message(group.ID, "x")); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("former member sent: %v", err)
	}
	if _, err := s.ListMessages(ctx, c, group.ID, protocol.ListMessagesQuery{}); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("former member read: %v", err)
	}
	if _, err := s.SendMessage(ctx, b, message(directID, "recent")); err != nil {
		t.Fatal(err)
	}
	chats, err := s.Conversations(ctx, a)
	if err != nil || len(chats) != 3 || chats[0].ID != directID || len(chats[0].Members) != 2 || chats[0].LastSeq != 1 {
		t.Fatalf("conversations: %+v %v", chats, err)
	}
	if err := s.RemoveMember(ctx, group.ID, a, human(a)); err != nil {
		t.Fatal(err)
	}
	if err := s.RemoveMember(ctx, group.ID, b, agent); err != nil {
		t.Fatalf("owner succession: %v", err)
	}
}
