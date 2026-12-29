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

// Start transactions together and join before any assertion can clean up the
// isolated schema. Each result index has exactly one writer.
func concurrent(n int, work func(int) error) []error {
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make([]error, n)
	for i := range n {
		wg.Go(func() {
			<-start
			results[i] = work(i)
		})
	}
	close(start)
	wg.Wait()
	return results
}

func TestConcurrentNumberIssuance(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const count = 24
	users := make([]protocol.User, count)
	results := concurrent(count, func(i int) error {
		name := fmt.Sprintf("user%d", i)
		u, err := s.Register(ctx, store.Registration{Email: name + "@example.invalid", DisplayName: name, PasswordHash: "fixture"},
			store.NewSession{ID: uuid.New(), TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)})
		users[i] = u
		return err
	})
	seen := map[string]bool{}
	for i, err := range results {
		if err != nil {
			t.Fatal(err)
		}
		u := users[i]
		if seen[u.ChatNo] || u.Username != "u_"+u.ChatNo || (u.Role == protocol.RoleOwner) != (u.ChatNo == "100001") ||
			u.Role != protocol.RoleOwner && (store.IsReservedVanityNo(u.ChatNo) || len(u.ChatNo) != 6) {
			t.Fatalf("invalid assignment %+v", u)
		}
		seen[u.ChatNo] = true
	}
	if !seen["100001"] {
		t.Fatal("no bootstrap owner")
	}
	groups := make([]protocol.Conversation, count)
	results = concurrent(count, func(i int) error {
		c, err := s.CreateGroup(ctx, users[i].ID, protocol.CreateGroupRequest{Title: "pair", Members: []protocol.Actor{human(users[(i+1)%count].ID)}})
		groups[i] = c
		return err
	})
	for i, err := range results {
		if err != nil {
			t.Fatal(err)
		}
		no := groups[i].GroupNo
		if no == nil || len(*no) != 8 || seen[*no] || store.IsReservedVanityNo(*no) {
			t.Fatalf("group number: %+v", groups[i])
		}
		seen[*no] = true
	}
}

func TestSimultaneousBlocksPreserveFirstRequester(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	users := []uuid.UUID{storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob")}
	dm, err := s.Direct(ctx, users[0], human(users[1]))
	if err != nil {
		t.Fatal(err)
	}
	results := concurrent(2, func(i int) error {
		return s.BlockUser(ctx, users[i], users[1-i])
	})
	if results[0] != nil {
		users[0], users[1] = users[1], users[0]
		results[0], results[1] = results[1], results[0]
	}
	if results[0] != nil || !errors.Is(results[1], store.ErrConflict) {
		t.Fatalf("expected one accepted block: %v", results)
	}
	blocker, other := users[0], users[1]
	if err := s.UnblockUser(ctx, other, blocker); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("second requester could remove the block: %v", err)
	}
	for _, user := range users {
		if _, err := s.SendMessage(ctx, user, message(dm.ID, "retry")); !errors.Is(err, store.ErrBlocked) {
			t.Fatalf("blocked send: %v", err)
		}
	}
	if err := s.UnblockUser(ctx, blocker, other); err != nil {
		t.Fatal(err)
	}
	sent, err := s.SendMessage(ctx, other, message(dm.ID, "retry"))
	if err != nil || !sent.Created || sent.Message.Seq != 1 {
		t.Fatalf("blocked send consumed sequence or retry key: %+v %v", sent, err)
	}
}

func TestReactionCapAndRecallConcurrency(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	a, b := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob")
	chat, err := s.Direct(ctx, a, human(b))
	if err != nil {
		t.Fatal(err)
	}
	sent, err := s.SendMessage(ctx, a, message(chat.ID, "bounded"))
	if err != nil {
		t.Fatal(err)
	}
	id := sent.Message.ID
	toggle := func(user uuid.UUID, emoji string, active bool) (protocol.Message, error) {
		return s.ToggleReaction(ctx, user, chat.ID, id, protocol.ToggleReactionRequest{Emoji: emoji, Active: active})
	}
	results := concurrent(36, func(i int) error {
		_, err := toggle(a, fmt.Sprintf("reaction_%d", i), true)
		return err
	})
	successes := 0
	for _, err := range results {
		if err == nil {
			successes++
		} else if !errors.Is(err, store.ErrConflict) {
			t.Fatal(err)
		}
	}
	if successes != 20 {
		t.Fatalf("accepted %d reaction kinds", successes)
	}
	page, err := s.ListMessages(ctx, b, chat.ID, protocol.ListMessagesQuery{})
	if err != nil || len(page.Messages) != 1 || len(page.Messages[0].Reactions) != 20 {
		t.Fatalf("after cap: %+v %v", page, err)
	}
	existing := page.Messages[0].Reactions[0].Emoji
	for _, user := range []uuid.UUID{a, b, b} {
		if _, err := toggle(user, existing, true); err != nil {
			t.Fatalf("existing emoji at cap: %v", err)
		}
	}
	if _, err := toggle(a, existing, false); err != nil {
		t.Fatal(err)
	}
	if _, err := toggle(a, "new", true); !errors.Is(err, store.ErrConflict) {
		t.Fatal("partial removal freed an occupied slot")
	}
	if _, err := toggle(b, existing, false); err != nil {
		t.Fatal(err)
	}
	if got, err := toggle(a, "new", true); err != nil || len(got.Reactions) != 20 {
		t.Fatalf("did not reuse slot: %v", err)
	}
	results = concurrent(24, func(i int) error {
		if i == 0 {
			_, err := s.RecallMessage(ctx, a, chat.ID, id)
			return err
		}
		if i%2 == 0 {
			_, err := s.EditMessage(ctx, a, chat.ID, id, protocol.EditMessageRequest{Blocks: message(chat.ID, "replacement").Blocks})
			return err
		}
		_, err := toggle(b, "new", true)
		return err
	})
	for i, err := range results {
		if err != nil && (i == 0 || !errors.Is(err, store.ErrConflict)) {
			t.Fatalf("mutation %d: %v", i, err)
		}
	}
	again, err := s.SendMessage(ctx, a, message(chat.ID, "bounded"))
	if err != nil || again.Created || again.Message.ID != id || again.Message.Status != protocol.MessageStatusRecalled ||
		again.Message.RecalledAt == nil || len(again.Message.Reactions) != 0 || len(again.Message.Blocks) != 0 || again.Message.PlainText != "" {
		t.Fatalf("racing edits resurrected recall: %+v %v", again, err)
	}
}

func TestOneGroupOwnerUnderConcurrentTransfers(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	a, b, c := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob"), storetest.User(t, pool, "carol")
	group, err := s.CreateGroup(ctx, a, protocol.CreateGroupRequest{Title: "Team", Members: []protocol.Actor{human(b), human(c)}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE users SET status='suspended' WHERE id=$1", b); err != nil {
		t.Fatal(err)
	}
	if _, err := s.TransferGroupOwner(ctx, group.ID, a, b); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("suspended successor: %v", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE users SET status='active' WHERE id=$1", b); err != nil {
		t.Fatal(err)
	}
	targets := []uuid.UUID{b, c}
	results := concurrent(len(targets), func(i int) error {
		_, err := s.TransferGroupOwner(ctx, group.ID, a, targets[i])
		return err
	})
	var winner uuid.UUID
	for i, err := range results {
		if err == nil && winner == uuid.Nil {
			winner = targets[i]
		} else if !errors.Is(err, store.ErrForbidden) {
			t.Fatalf("transfer %d: %v", i, err)
		}
	}
	var owners int
	var consistent bool
	err = pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE role='owner'),
        bool_and(role=CASE WHEN actor_id=$2 THEN 'owner' WHEN actor_id=$3 THEN 'admin' ELSE 'member' END)
        FROM conversation_members WHERE conversation_id=$1`, group.ID, winner, a).Scan(&owners, &consistent)
	if err != nil || owners != 1 || !consistent || winner == uuid.Nil {
		t.Fatalf("winner=%v owners=%d consistent=%t: %v", winner, owners, consistent, err)
	}
}
