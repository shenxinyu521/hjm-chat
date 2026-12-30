package service_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestSearchMessagesValidation(t *testing.T) {
	// Invalid input must be rejected before calling the store.
	var messages service.MessageService
	for _, q := range []protocol.SearchMessagesQuery{
		{}, {Q: "　 \t\n"}, {Q: strings.Repeat("周", 101)}, {Q: "\xff"}, {Q: "ab\x00cd"},
		{Q: "a", ConversationID: new(uuid.Nil)},
		{Q: "a", Limit: new(int64(0))}, {Q: "a", Limit: new(int64(51))},
		{Q: "a", Offset: new(int64(-1))}, {Q: "a", Offset: new(service.MaxSequence + 1)},
	} {
		if _, err := messages.SearchMessages(t.Context(), uuid.New(), q); !errors.Is(err, service.ErrInvalid) {
			t.Errorf("query %+v: want invalid request, got %v", q, err)
		}
	}
}

func TestSearchMessagesUnicodeAndAccess(t *testing.T) {
	s, pool, _, _ := setup(t, service.Hooks{})
	ctx := t.Context()
	a, b := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bobby")
	dm, err := s.Direct(ctx, a, protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: b})
	if err != nil {
		t.Fatal(err)
	}
	term := strings.Repeat("周", 99) + "😀"
	sent, err := s.Messages.Send(ctx, a, protocol.MessageSendPayload{
		ConversationID: dm.ID, ClientMsgID: "unicode",
		Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "md", Text: term}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	q := protocol.SearchMessagesQuery{Q: "　" + term + "\t", ConversationID: &dm.ID, Limit: new(int64(50)), Offset: new(int64(0))}
	page, err := s.Messages.SearchMessages(ctx, b, q)
	if err != nil || page.Total != 1 || page.HasMore || len(page.Hits) != 1 || page.Hits[0].MessageID != sent.ID {
		t.Fatalf("100 trimmed runes: %+v, %v", page, err)
	}
	outsider := storetest.User(t, pool, "outsider")
	if _, err := s.Messages.SearchMessages(ctx, outsider, q); !errors.Is(err, service.ErrForbidden) {
		t.Fatalf("non-member: %v", err)
	}
}
