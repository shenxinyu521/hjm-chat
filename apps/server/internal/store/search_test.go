package store_test

import (
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func sendSearchText(t *testing.T, s *store.Store, sender, chat uuid.UUID, text string) protocol.Message {
	t.Helper()
	sent, err := s.SendMessage(t.Context(), sender, protocol.MessageSendPayload{
		ConversationID: chat, ClientMsgID: uuid.NewString(),
		Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "md", Text: text}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return sent.Message
}

func TestSearchMessagesLiteralMatchesAndMembership(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	a, b, c := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bobby"), storetest.User(t, pool, "carol")
	dm, err := s.Direct(ctx, a, human(b))
	if err != nil {
		t.Fatal(err)
	}
	group, err := s.CreateGroup(ctx, b, protocol.CreateGroupRequest{Title: "Team", Members: []protocol.Actor{human(a)}})
	if err != nil {
		t.Fatal(err)
	}
	private, err := s.Direct(ctx, b, human(c))
	if err != nil {
		t.Fatal(err)
	}
	first := sendSearchText(t, s, b, dm.ID, "群里讨论周会记录 Emerald 100%")
	second := sendSearchText(t, s, a, group.ID, "周会记录 EMERALD A_B")
	path := sendSearchText(t, s, b, group.ID, `C:\docs\%_`)
	sendSearchText(t, s, b, dm.ID, "1000 AxB C:docs")
	sendSearchText(t, s, b, private.ID, `群 周会记录 emerald 100% A_B C:\docs\%_`)
	// A matching agent ID must never count as human membership.
	if _, err := pool.Exec(ctx, `INSERT INTO conversation_members (conversation_id,actor_kind,actor_id)
		VALUES ($1,'agent',$2)`, private.ID, a); err != nil {
		t.Fatal(err)
	}

	check := func(term string, scope *uuid.UUID, want ...protocol.Message) {
		t.Helper()
		page, err := s.SearchMessages(ctx, a, protocol.SearchMessagesQuery{Q: term, ConversationID: scope})
		if err != nil || page.Hits == nil || page.Total != int64(len(want)) || len(page.Hits) != len(want) || page.HasMore {
			t.Fatalf("search %q: %+v, %v", term, page, err)
		}
		for i, msg := range want {
			h := page.Hits[i]
			if h.MessageID != msg.ID || h.ConversationID != msg.ConversationID || h.Seq != msg.Seq ||
				h.SenderKind != msg.SenderKind || h.SenderID == nil || *h.SenderID != *msg.SenderID ||
				h.PlainText != msg.PlainText || !h.CreatedAt.Equal(msg.CreatedAt) {
				t.Fatalf("search %q hit %d: %+v, want message %+v", term, i, h, msg)
			}
		}
	}
	check("群", nil, first)
	check("周会", nil, second, first)
	check("周会记", &dm.ID, first)
	check("  eMeRaLd ", nil, second, first)
	check("emerald", &group.ID, second)
	check("%", nil, path, first)
	check("_", nil, path, second)
	check(`\`, nil, path)
	check(`\%_`, nil, path)
	check("a_b", nil, second)
	check("missing", nil)
	for _, id := range []uuid.UUID{private.ID, uuid.New()} {
		if _, err := s.SearchMessages(ctx, a, protocol.SearchMessagesQuery{Q: "missing", ConversationID: &id}); !errors.Is(err, store.ErrForbidden) {
			t.Fatalf("non-member searching %s: %v", id, err)
		}
	}
	if _, err := s.LeaveConversation(ctx, group.ID, a); err != nil {
		t.Fatal(err)
	}
	check("周会", nil, first)
	if _, err := s.SearchMessages(ctx, a, protocol.SearchMessagesQuery{Q: "周会", ConversationID: &group.ID}); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("former member: %v", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE users SET status='suspended' WHERE id=$1", a); err != nil {
		t.Fatal(err)
	}
	check("周会", nil)
	if _, err := s.SearchMessages(ctx, a, protocol.SearchMessagesQuery{Q: "周会", ConversationID: &dm.ID}); !errors.Is(err, store.ErrForbidden) {
		t.Fatalf("suspended member: %v", err)
	}
}

func TestSearchMessagesPaginationAndTies(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	a, b := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bobby")
	dm, err := s.Direct(ctx, a, human(b))
	if err != nil {
		t.Fatal(err)
	}
	group, err := s.CreateGroup(ctx, a, protocol.CreateGroupRequest{Title: "Team", Members: []protocol.Actor{human(b)}})
	if err != nil {
		t.Fatal(err)
	}
	// The first 21 messages tie on time. Two of them also tie on seq=1.
	var ids []uuid.UUID
	for range 20 {
		ids = append(ids, sendSearchText(t, s, b, dm.ID, "page").ID)
	}
	tied := sendSearchText(t, s, b, group.ID, "page").ID
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at='2020-01-01 00:00:00+00'
		WHERE conversation_id IN ($1,$2)`, dm.ID, group.ID); err != nil {
		t.Fatal(err)
	}
	newest := sendSearchText(t, s, b, group.ID, "page").ID
	slices.Reverse(ids)
	ids = append(ids, tied)
	if ids[19].String() < ids[20].String() {
		ids[19], ids[20] = ids[20], ids[19]
	}
	want := append([]uuid.UUID{newest}, ids...)
	check := func(limit, offset *int64, more bool, expected []uuid.UUID) {
		t.Helper()
		page, err := s.SearchMessages(ctx, a, protocol.SearchMessagesQuery{Q: "page", Limit: limit, Offset: offset})
		if err != nil || page.Total != 22 || page.HasMore != more || page.Hits == nil || len(page.Hits) != len(expected) {
			t.Fatalf("want %d hits and more=%t, got %+v, %v", len(expected), more, page, err)
		}
		for i, id := range expected {
			if page.Hits[i].MessageID != id {
				t.Fatalf("hit %d: got %s, want %s", i, page.Hits[i].MessageID, id)
			}
		}
	}
	check(nil, nil, true, want[:20])
	check(new(int64(50)), nil, false, want)
	check(new(int64(1)), new(int64(20)), true, want[20:21])
	check(new(int64(1)), new(int64(21)), false, want[21:])
	check(nil, new(int64(22)), false, nil)
	check(nil, new(store.MaxSequence), false, nil)
}

func TestSearchMessagesSnapshotDuringHide(t *testing.T) {
	pool := storetest.Pool(t)
	s := store.New(pool)
	ctx := t.Context()
	user := storetest.User(t, pool, "reader")
	agent := storetest.Agent(t, pool, user)
	dm, err := s.Direct(ctx, user, protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: agent})
	if err != nil {
		t.Fatal(err)
	}
	// Leave text on the recalled row to test status filtering independently
	// of the normal recall path, which clears plain_text.
	if _, err := pool.Exec(ctx, `WITH chat AS (
        UPDATE conversations SET last_seq=last_seq+3, last_message_at=now() WHERE id=$1 RETURNING id,last_seq
    )
    INSERT INTO messages (conversation_id,seq,sender_kind,sender_id,status,blocks,plain_text)
    SELECT id,last_seq-n,kind,sender,status,'[]','通知' FROM chat CROSS JOIN (VALUES
        (2,'agent',$2::uuid,'final'), (1,'system',NULL,'final'), (0,'agent',$2,'recalled')
    ) AS items(n,kind,sender,status)`, dm.ID, agent); err != nil {
		t.Fatal(err)
	}
	q := protocol.SearchMessagesQuery{Q: "通知"}
	page, err := s.SearchMessages(ctx, user, q)
	if err != nil || page.Total != 2 || len(page.Hits) != 2 || page.Hits[0].SenderKind != protocol.SenderKindSystem ||
		page.Hits[0].SenderID != nil || page.Hits[1].SenderKind != protocol.SenderKindAgent ||
		page.Hits[1].SenderID == nil || *page.Hits[1].SenderID != agent {
		t.Fatalf("unexpected senders or recalled text: %+v, %v", page, err)
	}

	// Each page must reflect one visibility state while another connection
	// switches the member's watermark between the latest seq and zero.
	q.Limit = new(int64(1))
	results := concurrent(3, func(worker int) error {
		for i := range 24 {
			if worker == 0 {
				if _, err := s.UpdateConversationPreferences(ctx, dm.ID, user, protocol.UpdateConversationPreferencesRequest{Hide: new(i%2 == 0)}); err != nil {
					return err
				}
				continue
			}
			got, err := s.SearchMessages(ctx, user, q)
			if err != nil {
				return err
			}
			hidden := got.Total == 0 && got.Hits != nil && len(got.Hits) == 0 && !got.HasMore
			visible := got.Total == 2 && len(got.Hits) == 1 && got.Hits[0].Seq == 2 && got.HasMore
			if !hidden && !visible {
				return fmt.Errorf("inconsistent search snapshot: %+v", got)
			}
		}
		return nil
	})
	for _, err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
}
