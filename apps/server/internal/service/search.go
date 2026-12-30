package service

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (m *MessageService) SearchMessages(ctx context.Context, userID uuid.UUID, q protocol.SearchMessagesQuery) (protocol.SearchMessagesResponse, error) {
	q.Q = strings.TrimSpace(q.Q)
	if q.Q == "" || !utf8.ValidString(q.Q) || utf8.RuneCountInString(q.Q) > 100 || strings.ContainsRune(q.Q, '\x00') {
		return protocol.SearchMessagesResponse{}, ErrInvalid
	}
	if q.ConversationID != nil && *q.ConversationID == uuid.Nil ||
		!validPage(q.Limit, q.Offset) || q.Limit != nil && *q.Limit > 50 {
		return protocol.SearchMessagesResponse{}, ErrInvalid
	}
	return m.store.SearchMessages(ctx, userID, q)
}
