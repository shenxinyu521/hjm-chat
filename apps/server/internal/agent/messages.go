package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// appendMessage is the only allocation path for Agent messages, stream
// placeholders and approval cards. The optional callback runs in the same
// transaction and only for a newly allocated message.
func (s *Service) appendMessage(ctx context.Context, agentID uuid.UUID, req protocol.MessageSendPayload,
	status protocol.MessageStatus, onInsert func(pgx.Tx, uuid.UUID) error) (protocol.Message, bool, error) {
	if req.ConversationID == uuid.Nil || strings.TrimSpace(req.ClientMsgID) == "" ||
		req.ReplyToMessageID != nil && *req.ReplyToMessageID == uuid.Nil {
		return protocol.Message{}, false, errInvalid
	}
	// The database releases its conversation lock at commit. Keep another
	// local writer from publishing N+1 before we have announced N.
	order := &s.announce[req.ConversationID[0]]
	order.Lock()
	defer order.Unlock()
	var msg protocol.Message
	var created bool
	err := pgx.BeginTxFunc(ctx, s.db.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		if err := lockConversation(ctx, tx, agentID, req.ConversationID); err != nil {
			return err
		}
		// This is a new statement after acquiring the conversation lock. Its
		// snapshot sees any concurrent writer that committed while we waited.
		err := tx.QueryRow(ctx, `SELECT to_jsonb(m) FROM messages m
            WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3`,
			req.ConversationID, agentID, req.ClientMsgID).Scan(&msg)
		if err == nil {
			isApproval := onInsert != nil
			if isApproval != hasApprovalCard(msg) ||
				(status == protocol.MessageStatusFinal && msg.Status == protocol.MessageStatusStreaming) {
				return failure(409, "client_msg_id_conflict", "Message ID already used for another operation")
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("find prior message: %w", err)
		}

		var seq int64
		err = tx.QueryRow(ctx, `UPDATE conversations SET last_seq = last_seq + 1,
            last_message_at = NOW(), updated_at = NOW()
            WHERE id = $1 AND last_seq < 9007199254740991 RETURNING last_seq`, req.ConversationID).Scan(&seq)
		if errors.Is(err, pgx.ErrNoRows) {
			return failure(409, "sequence_limit", "Conversation sequence limit reached")
		}
		if err != nil {
			return fmt.Errorf("allocate message sequence: %w", err)
		}
		err = tx.QueryRow(ctx, `INSERT INTO messages (conversation_id, seq, sender_kind, sender_id,
            client_msg_id, reply_to_message_id, status, blocks, plain_text)
            VALUES ($1, $2, 'agent', $3, $4, $5, $6, $7, $8) RETURNING to_jsonb(messages)`,
			req.ConversationID, seq, agentID, req.ClientMsgID, req.ReplyToMessageID,
			status, req.Blocks, valueOr(req.PlainText, "")).Scan(&msg)
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23503" && req.ReplyToMessageID != nil {
				return failure(400, "invalid_reply", "Reply target is not in this conversation")
			}
			return fmt.Errorf("insert message: %w", err)
		}
		created = true
		if onInsert != nil {
			return onInsert(tx, msg.ID)
		}
		return nil
	})
	if err != nil {
		return protocol.Message{}, false, fmt.Errorf("append Agent message: %w", err)
	}
	if !created {
		return msg, false, nil
	}
	if status == protocol.MessageStatusStreaming {
		s.publish(ctx, convTopic(msg.ConversationID), protocol.ClientMessageStreamStart, protocol.MessageStreamStartPayload{
			MessageID: msg.ID, ConversationID: msg.ConversationID, Seq: msg.Seq,
			SenderKind: protocol.ActorKindAgent, SenderID: agentID,
		})
	} else {
		s.publish(ctx, convTopic(msg.ConversationID), protocol.ClientMessageCreated, protocol.MessageCreatedPayload{Message: msg})
	}
	return msg, true, nil
}

func lockConversation(ctx context.Context, tx pgx.Tx, agentID, convID uuid.UUID) error {
	// Lock in the same order as deletion. Membership cannot change until commit.
	var ok bool
	err := tx.QueryRow(ctx, `SELECT true FROM agents WHERE id = $1 AND status = 'active' FOR SHARE`, agentID).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return errToken
	}
	if err != nil {
		return fmt.Errorf("check active Agent: %w", err)
	}
	err = tx.QueryRow(ctx, `SELECT true FROM conversations c
        JOIN conversation_members m ON c.id = m.conversation_id
        WHERE c.id = $1 AND m.actor_kind = 'agent' AND m.actor_id = $2
        FOR UPDATE OF c FOR SHARE OF m`, convID, agentID).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return errMember
	}
	if err != nil {
		return fmt.Errorf("lock conversation: %w", err)
	}
	return nil
}

func hasApprovalCard(msg protocol.Message) bool {
	if len(msg.Blocks) != 1 {
		return false
	}
	_, ok := msg.Blocks[0].Value.(*protocol.ActionCardBlock)
	return ok
}

func (s *Service) sendMessage(ctx context.Context, agentID uuid.UUID, req protocol.MessageSendPayload) error {
	if len(req.Blocks) == 0 || !validBlocks(req.Blocks) {
		return errInvalid
	}
	if req.PlainText == nil {
		var parts []string
		for _, block := range req.Blocks {
			if md, ok := block.Value.(*protocol.MarkdownBlock); ok {
				parts = append(parts, md.Text)
			}
		}
		text := strings.Join(parts, "\n")
		req.PlainText = &text
	}
	_, _, err := s.appendMessage(ctx, agentID, req, protocol.MessageStatusFinal, nil)
	return err
}

// Action cards are minted exclusively by CreateApprovalMessage. Accepting
// arbitrary cards via send, delta or end would allow forged approval states.
func validBlocks(blocks protocol.MessageBlocks) bool {
	if blocks == nil {
		return false
	}
	seen := make(map[string]bool, len(blocks))
	for _, block := range blocks {
		id := blockID(block)
		if id == "" || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

func blockID(block protocol.RichBlock) string {
	switch b := block.Value.(type) {
	case *protocol.MarkdownBlock:
		return b.ID
	case *protocol.ThinkingBlock:
		return b.ID
	case *protocol.EmbedCardBlock:
		if b.Title != "" {
			return b.ID
		}
	case *protocol.ToolCallBlock:
		if b.Name == "" {
			return ""
		}
		switch b.Status {
		case protocol.ToolCallStatusPending, protocol.ToolCallStatusRunning, protocol.ToolCallStatusSucceeded, protocol.ToolCallStatusFailed:
			return b.ID
		}
	}
	return ""
}
