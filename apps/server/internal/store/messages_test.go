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

func human(id uuid.UUID) protocol.Actor {
	return protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: id}
}

func message(id uuid.UUID, key string) protocol.MessageSendPayload {
	return protocol.MessageSendPayload{ConversationID: id, ClientMsgID: key, Blocks: []protocol.RichBlock{
		{Value: protocol.MarkdownBlock{ID: "m1", Text: "hello"}},
		{Value: &protocol.MarkdownBlock{ID: "m2", Text: "world"}},
	}}
}

func TestConcurrentMessageSequencesAndRetries(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	a, b := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bob")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	dm, err := s.Direct(ctx, a, human(b))
	if err != nil {
		t.Fatal(err)
	}
	const unique = 80
	const attempts = unique * 3
	type outcome struct {
		result store.SendResult
		err    error
		key    string
	}
	results := make(chan outcome, attempts)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range attempts {
		wg.Go(func() {
			<-start
			key := fmt.Sprint(i % unique)
			result, err := s.SendMessage(ctx, a, message(dm.ID, key))
			results <- outcome{result, err, key}
		})
	}
	close(start)
	wg.Wait()
	close(results)
	seqs := map[int64]bool{}
	ids := map[string]uuid.UUID{}
	for r := range results {
		if r.err != nil {
			t.Fatal(r.err)
		}
		msg := r.result.Message
		if msg.PlainText != "hello\nworld" || msg.ClientMsgID == nil || *msg.ClientMsgID != r.key {
			t.Fatalf("wrong message: %+v", msg)
		}
		if id, ok := ids[r.key]; ok && id != msg.ID {
			t.Fatalf("duplicate changed id for %s", r.key)
		}
		ids[r.key] = msg.ID
		if r.result.Created {
			if seqs[msg.Seq] {
				t.Fatalf("duplicate allocation of %d", msg.Seq)
			}
			seqs[msg.Seq] = true
		}
	}
	if len(ids) != unique || len(seqs) != unique {
		t.Fatalf("ids=%d sequences=%d", len(ids), len(seqs))
	}
	for i := range unique {
		if !seqs[int64(i+1)] {
			t.Fatalf("gap at %d", i+1)
		}
	}
	var last, read, count int
	if err := pool.QueryRow(ctx, `SELECT c.last_seq,m.last_read_seq,(SELECT count(*) FROM messages WHERE conversation_id=c.id)
        FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
        WHERE c.id=$1 AND m.actor_id=$2`, dm.ID, a).Scan(&last, &read, &count); err != nil || last != unique || read != last || count != last {
		t.Fatalf("last=%d read=%d count=%d err=%v", last, read, count, err)
	}
	// A failed FK check must also roll back the sequence increment.
	group, err := s.CreateGroup(ctx, a, protocol.CreateGroupRequest{Title: "other", Members: []protocol.Actor{human(b)}})
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.SendMessage(ctx, a, message(group.ID, "other"))
	if err != nil {
		t.Fatal(err)
	}
	invalid := message(dm.ID, "cross-conversation")
	invalid.ReplyToMessageID = &other.Message.ID
	if _, err := s.SendMessage(ctx, a, invalid); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("accepted foreign reply: %v", err)
	}
	next, err := s.SendMessage(ctx, b, message(dm.ID, "0"))
	if err != nil || !next.Created || next.Message.Seq != unique+1 {
		t.Fatalf("after rollback: %+v %v", next, err)
	}
	check := func(q protocol.ListMessagesQuery, first, last int64, more bool) {
		t.Helper()
		page, err := s.ListMessages(ctx, b, dm.ID, q)
		if err != nil || page.HasMore != more || page.Messages == nil || int64(len(page.Messages)) != last-first+1 {
			t.Fatalf("page length=%d more=%v err=%v", len(page.Messages), page.HasMore, err)
		}
		for i, m := range page.Messages {
			if m.Seq != first+int64(i) {
				t.Fatalf("unexpected seq %d at %d", m.Seq, i)
			}
		}
	}
	check(protocol.ListMessagesQuery{}, 32, 81, true)
	check(protocol.ListMessagesQuery{AfterSeq: new(int64(0))}, 1, 50, true)
	check(protocol.ListMessagesQuery{BeforeSeq: new(int64(20)), Limit: new(int64(3))}, 17, 19, true)
	check(protocol.ListMessagesQuery{AfterSeq: new(int64(77)), BeforeSeq: new(int64(81)), Limit: new(int64(3))}, 78, 80, false)
	check(protocol.ListMessagesQuery{AfterSeq: new(int64(81))}, 82, 81, false)
	if read, err := s.MarkRead(ctx, a, dm.ID, 20); err != nil || read != unique {
		t.Fatalf("cursor regressed to %d: %v", read, err)
	}
	if read, err := s.MarkRead(ctx, a, dm.ID, 100); err != nil || read != unique+1 {
		t.Fatalf("future cursor %d: %v", read, err)
	}
}
