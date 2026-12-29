package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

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
		case protocol.ImageBlock:
			parts = append(parts, "[图片] "+b.Filename)
		case *protocol.ImageBlock:
			parts = append(parts, "[图片] "+b.Filename)
		case protocol.FileBlock:
			parts = append(parts, "[文件] "+b.Filename)
		case *protocol.FileBlock:
			parts = append(parts, "[文件] "+b.Filename)
		}
	}
	return strings.Join(parts, "\n")
}

// The contract excludes these four optional fields from pgx reflection.
// Map them on a separate row, leaving the shared Agent DTO untouched.
type messageRow struct {
	protocol.Message
	EditedAt     *time.Time
	RecalledAt   *time.Time
	Reactions    []protocol.ReactionGroup
	ReplyPreview *protocol.ReplyPreview
}

// First select the bounded window using the history index in its natural
// direction. Only the selected messages need replies and reaction groups.
// A single statement keeps every field of the snapshot consistent.
func readMessages(ctx context.Context, q queryer, id uuid.UUID, messageID *uuid.UUID, after, before *int64, limit int64) ([]protocol.Message, error) {
	rows, err := list[messageRow](ctx, q, `WITH page AS (
        (SELECT * FROM messages WHERE conversation_id=$1 AND id=$2::uuid)
        UNION ALL
        (SELECT * FROM messages WHERE conversation_id=$1 AND $2 IS NULL AND seq>$3::bigint
            AND ($4::bigint IS NULL OR seq<$4) ORDER BY seq LIMIT $5)
        UNION ALL
        (SELECT * FROM messages WHERE conversation_id=$1 AND $2 IS NULL AND $3 IS NULL
            AND ($4 IS NULL OR seq<$4) ORDER BY seq DESC LIMIT $5)
    )
    SELECT m.id,m.conversation_id,m.seq,m.sender_kind,m.sender_id,m.client_msg_id,m.reply_to_message_id,
        m.status,m.blocks,m.plain_text,m.created_at,m.updated_at,m.edited_at,m.recalled_at,
        CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('id',r.id,'seq',r.seq,'sender_kind',r.sender_kind,
            'sender_id',r.sender_id,'plain_text',r.plain_text,'status',r.status) END AS reply_preview,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('emoji',g.emoji,'count',g.n,'user_ids',g.users)
                    ORDER BY g.first_at,g.emoji)
            FROM (SELECT emoji,count(*) AS n,array_agg(user_id ORDER BY created_at,user_id) AS users,
                        min(created_at) AS first_at
                  FROM message_reactions WHERE message_id=m.id GROUP BY emoji) g),'[]'::jsonb) AS reactions
    FROM page m LEFT JOIN messages r ON r.conversation_id=m.conversation_id AND r.id=m.reply_to_message_id
    ORDER BY m.seq`, id, messageID, after, before, limit)
	if err != nil {
		return nil, err
	}
	messages := make([]protocol.Message, len(rows))
	for i, row := range rows {
		m := row.Message
		m.EditedAt, m.RecalledAt = row.EditedAt, row.RecalledAt
		m.Reactions, m.ReplyPreview = row.Reactions, row.ReplyPreview
		messages[i] = m
	}
	return messages, nil
}

func readMessage(ctx context.Context, q queryer, id, messageID uuid.UUID) (protocol.Message, error) {
	msgs, err := readMessages(ctx, q, id, &messageID, nil, nil, 1)
	if err != nil {
		return protocol.Message{}, err
	}
	if len(msgs) != 1 {
		return protocol.Message{}, ErrNotFound
	}
	return msgs[0], nil
}

func (s *Store) SendMessage(ctx context.Context, userID uuid.UUID, in protocol.MessageSendPayload) (SendResult, error) {
	return transact(ctx, s, "send message", func(tx pgx.Tx) (SendResult, error) {
		var result SendResult
		// The row lock precedes the lookup, so two first attempts for the
		// same idempotency key cannot both allocate a seq.
		access, err := lockConversation(ctx, tx, in.ConversationID, userID)
		if err != nil {
			return result, err
		}
		if access.disbanded {
			return result, ErrDisbanded
		}
		if access.kind == protocol.ConversationKindDM {
			var blocked bool
			err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM conversation_members other
                JOIN friendships f ON LEAST(f.requester_id,f.addressee_id)=LEAST($2::uuid,other.actor_id)
                    AND GREATEST(f.requester_id,f.addressee_id)=GREATEST($2::uuid,other.actor_id)
                WHERE other.conversation_id=$1 AND other.actor_kind='human' AND other.actor_id<>$2 AND f.status='blocked')`,
				in.ConversationID, userID).Scan(&blocked)
			if err != nil {
				return result, fmt.Errorf("check DM block: %w", err)
			}
			if blocked {
				return result, ErrBlocked
			}
		}
		var messageID uuid.UUID
		err = tx.QueryRow(ctx, `SELECT id FROM messages WHERE conversation_id=$1 AND sender_id=$2 AND client_msg_id=$3`,
			in.ConversationID, userID, in.ClientMsgID).Scan(&messageID)
		if err == nil {
			result.Message, err = readMessage(ctx, tx, in.ConversationID, messageID)
			return result, err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return result, fmt.Errorf("check message retry: %w", err)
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
		err = tx.QueryRow(ctx, `INSERT INTO messages
            (conversation_id,seq,sender_kind,sender_id,client_msg_id,reply_to_message_id,blocks,plain_text)
            VALUES ($1,$2,'human',$3,$4,$5,$6,$7)
            RETURNING id`,
			in.ConversationID, seq, userID, in.ClientMsgID, in.ReplyToMessageID, in.Blocks, plainText(in)).Scan(&messageID)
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
		msg, err := readMessage(ctx, tx, in.ConversationID, messageID)
		return SendResult{Message: msg, Created: true}, err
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
		if _, err := memberRole(ctx, tx, id, userID); err != nil {
			return page, err
		}
		messages, err := readMessages(ctx, tx, id, nil, q.AfterSeq, q.BeforeSeq, limit+1)
		if err != nil {
			return page, err
		}
		if int64(len(messages)) > limit {
			page.HasMore = true
			if q.AfterSeq == nil {
				messages = messages[1:]
			} else {
				messages = messages[:limit]
			}
		}
		page.Messages = messages
		return page, nil
	})
}

type messageAccess struct {
	author, moderator bool
	status            protocol.MessageStatus
	createdAt         time.Time
}

// The conversation lock serializes all human mutations, including the
// distinct-emoji limit and removal of reactions on recall, across servers.
func (s *Store) changeMessage(ctx context.Context, userID, id, messageID uuid.UUID, op string, apply func(pgx.Tx, messageAccess) error) (protocol.Message, error) {
	return transact(ctx, s, op, func(tx pgx.Tx) (protocol.Message, error) {
		var empty protocol.Message
		chat, err := lockConversation(ctx, tx, id, userID)
		if err != nil {
			return empty, err
		}
		if chat.disbanded {
			return empty, ErrDisbanded
		}
		access := messageAccess{moderator: chat.moderator()}
		err = tx.QueryRow(ctx, `SELECT sender_kind='human' AND sender_id=$3,status,created_at
            FROM messages WHERE conversation_id=$1 AND id=$2`, id, messageID, userID).
			Scan(&access.author, &access.status, &access.createdAt)
		if err != nil {
			return empty, fmt.Errorf("find target message: %w", err)
		}
		if access.status == protocol.MessageStatusRecalled {
			return empty, ErrConflict
		}
		if err := apply(tx, access); err != nil {
			return empty, err
		}
		return readMessage(ctx, tx, id, messageID)
	})
}

func (s *Store) EditMessage(ctx context.Context, userID, id, messageID uuid.UUID, in protocol.EditMessageRequest) (protocol.Message, error) {
	if len(in.Blocks) == 0 {
		return protocol.Message{}, ErrInvalid
	}
	return s.changeMessage(ctx, userID, id, messageID, "edit message", func(tx pgx.Tx, access messageAccess) error {
		if !access.author {
			return ErrForbidden
		}
		if access.status != protocol.MessageStatusFinal {
			return ErrConflict
		}
		text := plainText(protocol.MessageSendPayload{Blocks: in.Blocks, PlainText: in.PlainText})
		_, err := tx.Exec(ctx, `UPDATE messages SET blocks=$3,plain_text=$4,edited_at=now(),updated_at=now()
            WHERE conversation_id=$1 AND id=$2`, id, messageID, in.Blocks, text)
		return err
	})
}

func (s *Store) RecallMessage(ctx context.Context, userID, id, messageID uuid.UUID) (protocol.Message, error) {
	return s.changeMessage(ctx, userID, id, messageID, "recall message", func(tx pgx.Tx, access messageAccess) error {
		if !access.moderator {
			if !access.author {
				return ErrForbidden
			}
			if time.Since(access.createdAt) > 2*time.Minute {
				return ErrRecallExpired
			}
		}
		if access.moderator && !access.author {
			// An Agent approval must not outlive its card. Match the approval
			// handler's lock order (approval before message).
			if _, err := tx.Exec(ctx, `UPDATE agent_approvals SET status='expired'
                WHERE conversation_id=$1 AND message_id=$2 AND status='pending'`, id, messageID); err != nil {
				return fmt.Errorf("expire recalled approval: %w", err)
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE messages SET status='recalled',recalled_at=now(),blocks='[]'::jsonb,
            plain_text='',updated_at=now() WHERE conversation_id=$1 AND id=$2`, id, messageID); err != nil {
			return fmt.Errorf("clear recalled message: %w", err)
		}
		_, err := tx.Exec(ctx, "DELETE FROM message_reactions WHERE message_id=$1", messageID)
		return err
	})
}

func (s *Store) ToggleReaction(ctx context.Context, userID, id, messageID uuid.UUID, in protocol.ToggleReactionRequest) (protocol.Message, error) {
	emoji := strings.TrimSpace(in.Emoji)
	if emoji == "" || utf8.RuneCountInString(emoji) > 16 {
		return protocol.Message{}, ErrInvalid
	}
	return s.changeMessage(ctx, userID, id, messageID, "toggle reaction", func(tx pgx.Tx, access messageAccess) error {
		if access.status != protocol.MessageStatusFinal {
			return ErrConflict
		}
		if !in.Active {
			_, err := tx.Exec(ctx, `DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3`, messageID, userID, emoji)
			return err
		}
		// Exclude the requested kind so existing reactions at the cap are
		// still idempotent and other users may join any of the twenty.
		var full bool
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT emoji)>=20 FROM message_reactions
            WHERE message_id=$1 AND emoji<>$2`, messageID, emoji).Scan(&full); err != nil {
			return fmt.Errorf("count reaction kinds: %w", err)
		}
		if full {
			return ErrConflict
		}
		_, err := tx.Exec(ctx, `INSERT INTO message_reactions (message_id,user_id,emoji)
            VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, messageID, userID, emoji)
		return err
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
