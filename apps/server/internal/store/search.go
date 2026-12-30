package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func (s *Store) SearchMessages(ctx context.Context, userID uuid.UUID, q protocol.SearchMessagesQuery) (protocol.SearchMessagesResponse, error) {
	if q.ConversationID == nil {
		return searchMessages(ctx, s.pool, userID, q)
	}
	// Keep membership locked through the scoped search, even for an empty page.
	return transact(ctx, s, "search conversation messages", func(tx pgx.Tx) (protocol.SearchMessagesResponse, error) {
		if _, err := memberRole(ctx, tx, *q.ConversationID, userID); err != nil {
			return protocol.SearchMessagesResponse{}, err
		}
		return searchMessages(ctx, tx, userID, q)
	})
}

// Count and page the same narrow set of keys. Fetch text and sender details
// only for the page, and keep the exact count even when OFFSET exhausts it.
const searchMessagesSQL = `WITH matches AS (
    SELECT m.id, m.created_at, m.seq
    FROM messages m
    JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
        AND cm.actor_kind = 'human' AND cm.actor_id = $1
    WHERE ($2::uuid IS NULL OR cm.conversation_id = $2)
        AND EXISTS (SELECT FROM users WHERE id = $1 AND status = 'active')
        AND m.seq > cm.hidden_before_seq
        AND m.status <> 'recalled' AND m.plain_text <> ''
        AND lower(m.plain_text) LIKE $3 ESCAPE '\'
), page AS (
    SELECT m.id FROM matches m
    ORDER BY m.created_at DESC, m.seq DESC, m.id DESC
    LIMIT $4 OFFSET $5
), hits AS (
    SELECT m.id AS message_id, m.conversation_id, m.seq, m.sender_kind, m.sender_id, m.plain_text, m.created_at
    FROM page p JOIN messages m ON m.id = p.id
)
SELECT (SELECT count(*) FROM matches) AS total,
    COALESCE(json_agg(h ORDER BY h.created_at DESC, h.seq DESC, h.message_id DESC), '[]'::json) AS hits
FROM hits h`

func searchMessages(ctx context.Context, db queryer, userID uuid.UUID, q protocol.SearchMessagesQuery) (protocol.SearchMessagesResponse, error) {
	limit, offset := int64(20), int64(0)
	if q.Limit != nil {
		limit = *q.Limit
	}
	if q.Offset != nil {
		offset = *q.Offset
	}
	term := strings.TrimSpace(q.Q)
	if term == "" || limit < 1 || limit > 50 || offset < 0 || offset > MaxSequence {
		return protocol.SearchMessagesResponse{}, ErrInvalid
	}
	pattern := "%" + likeEscaper.Replace(strings.ToLower(term)) + "%"
	page, err := one[protocol.SearchMessagesResponse](ctx, db, searchMessagesSQL, userID, q.ConversationID, pattern, limit, offset)
	if err != nil {
		return protocol.SearchMessagesResponse{}, err
	}
	page.HasMore = offset+int64(len(page.Hits)) < page.Total
	return page, nil
}
