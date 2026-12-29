package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// MaxSequence is the highest safe integer in the shared JSON contracts.
const MaxSequence int64 = 1<<53 - 1

// SendResult distinguishes the transaction that allocated the sequence number from
// a retry. Only the former may publish a message or trigger an Agent.
type SendResult struct {
	Message protocol.Message
	Created bool
}

func plainText(in protocol.MessageSendPayload) string {
	if in.PlainText != nil {
		return *in.PlainText
	}
	var parts []string
	for _, block := range in.Blocks {
		switch b := block.Value.(type) {
		case protocol.MarkdownBlock:
			parts = append(parts, b.Text)
		case *protocol.MarkdownBlock:
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func checkMember(ctx context.Context, q queryer, conversationID, userID uuid.UUID) error {
	// In a transaction, prevent removal until all authorized work is done.
	var allowed bool
	err := q.QueryRow(ctx, `SELECT true FROM conversation_members m JOIN users u ON m.actor_id=u.id
        WHERE m.conversation_id=$1 AND m.actor_kind='human' AND m.actor_id=$2 AND u.status='active'
        FOR KEY SHARE OF m`, conversationID, userID).Scan(&allowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	return dbError("check conversation membership", err)
}

func (s *Store) CheckMember(ctx context.Context, conversationID, userID uuid.UUID) error {
	return checkMember(ctx, s.pool, conversationID, userID)
}

func (s *Store) SendMessage(ctx context.Context, userID uuid.UUID, in protocol.MessageSendPayload) (SendResult, error) {
	return transact(ctx, s, "send message", func(tx pgx.Tx) (SendResult, error) {
		var result SendResult
		// The row lock precedes the lookup, so two first attempts for the
		// same idempotency key cannot both allocate a seq.
		if _, err := lockConversation(ctx, tx, in.ConversationID); err != nil {
			return result, err
		}
		if err := checkMember(ctx, tx, in.ConversationID, userID); err != nil {
			return result, err
		}
		existing, err := one[protocol.Message](ctx, tx, `SELECT id,conversation_id,seq,sender_kind,sender_id,client_msg_id,
            reply_to_message_id,status,blocks,plain_text,created_at,updated_at FROM messages
            WHERE conversation_id=$1 AND sender_id=$2 AND client_msg_id=$3`, in.ConversationID, userID, in.ClientMsgID)
		if err == nil {
			return SendResult{Message: existing}, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return result, err
		}
		var seq int64
		err = tx.QueryRow(ctx, `UPDATE conversations SET last_seq=last_seq+1,last_message_at=NOW(),updated_at=NOW()
            WHERE id=$1 RETURNING last_seq`, in.ConversationID).Scan(&seq)
		if err != nil {
			return result, fmt.Errorf("allocate message sequence: %w", err)
		}
		if seq > MaxSequence {
			return result, ErrConflict
		}
		msg, err := one[protocol.Message](ctx, tx, `INSERT INTO messages
            (conversation_id,seq,sender_kind,sender_id,client_msg_id,reply_to_message_id,blocks,plain_text)
            VALUES ($1,$2,'human',$3,$4,$5,$6,$7)
            RETURNING id,conversation_id,seq,sender_kind,sender_id,client_msg_id,reply_to_message_id,
                status,blocks,plain_text,created_at,updated_at`,
			in.ConversationID, seq, userID, in.ClientMsgID, in.ReplyToMessageID, in.Blocks, plainText(in))
		if err != nil {
			return result, err
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_members SET last_read_seq=GREATEST(last_read_seq,$3)
            WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=$2`, in.ConversationID, userID, seq)
		if err != nil {
			return result, fmt.Errorf("mark sent message read: %w", err)
		}
		if tag.RowsAffected() != 1 {
			return result, ErrForbidden
		}
		return SendResult{Message: msg, Created: true}, nil
	})
}

func (s *Store) ListMessages(ctx context.Context, userID, id uuid.UUID, q protocol.ListMessagesQuery) (protocol.ListMessagesResponse, error) {
	var page protocol.ListMessagesResponse
	limit := int64(50)
	if q.Limit != nil {
		limit = *q.Limit
	}
	if limit < 1 || limit > 100 {
		return page, ErrInvalid
	}
	// Hold the member row until history is read. A concurrent removal either
	// waits for this read or prevents it, including on an empty conversation.
	return transact(ctx, s, "list messages", func(tx pgx.Tx) (protocol.ListMessagesResponse, error) {
		if err := checkMember(ctx, tx, id, userID); err != nil {
			return page, err
		}
		var messages []protocol.Message
		var err error
		if q.AfterSeq != nil {
			messages, err = list[protocol.Message](ctx, tx, `SELECT id,conversation_id,seq,sender_kind,sender_id,client_msg_id,
                reply_to_message_id,status,blocks,plain_text,created_at,updated_at FROM messages
                WHERE conversation_id=$1 AND seq>$2 AND ($3::bigint IS NULL OR seq<$3)
                ORDER BY seq ASC LIMIT $4`, id, *q.AfterSeq, q.BeforeSeq, limit+1)
		} else {
			// Initial load and scroll-back select the closest older page.
			messages, err = list[protocol.Message](ctx, tx, `SELECT id,conversation_id,seq,sender_kind,sender_id,client_msg_id,
                reply_to_message_id,status,blocks,plain_text,created_at,updated_at FROM messages
                WHERE conversation_id=$1 AND ($2::bigint IS NULL OR seq<$2)
                ORDER BY seq DESC LIMIT $3`, id, q.BeforeSeq, limit+1)
		}
		if err != nil {
			return page, err
		}
		if int64(len(messages)) > limit {
			page.HasMore = true
			messages = messages[:limit]
		}
		if q.AfterSeq == nil {
			slices.Reverse(messages)
		}
		page.Messages = messages
		return page, nil
	})
}

func (s *Store) MarkRead(ctx context.Context, userID, id uuid.UUID, seq int64) (int64, error) {
	var read int64
	err := s.pool.QueryRow(ctx, `UPDATE conversation_members m
        SET last_read_seq=GREATEST(m.last_read_seq, LEAST($3,c.last_seq))
        FROM conversations c WHERE m.conversation_id=c.id AND m.conversation_id=$1
        AND m.actor_kind='human' AND m.actor_id=$2 RETURNING m.last_read_seq`, id, userID, seq).Scan(&read)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrForbidden
	}
	return read, dbError("update read cursor", err)
}
