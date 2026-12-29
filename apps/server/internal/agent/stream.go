package agent

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// A stream ID is only unique within an Agent's conversation. Each session
// owns its map, so reconnecting cannot resume another connection's stream.
type streamKey struct {
	conversation uuid.UUID
	id           string
}

func (s *Service) startStream(ctx context.Context, p *session, start protocol.StreamStartPayload) error {
	if start.StreamID == "" {
		return errInvalid
	}
	msg, created, err := s.appendMessage(ctx, p.id, protocol.MessageSendPayload{
		ConversationID: start.ConversationID, ReplyToMessageID: start.ReplyToMessageID,
		ClientMsgID: "stream:" + start.StreamID, Blocks: protocol.MessageBlocks{},
	}, protocol.MessageStatusStreaming, nil)
	if err != nil {
		return err
	}
	// A replay must not resurrect a terminal message.
	if !created {
		return nil
	}
	// The session gate is held until this binding is installed, including
	// against incoming deltas, replacement and disconnect cleanup.
	p.streams[streamKey{msg.ConversationID, start.StreamID}] = msg.ID
	return nil
}

func (s *Service) sendDelta(ctx context.Context, p *session, delta protocol.StreamDeltaPayload) error {
	var key streamKey
	var out protocol.MessageStreamDeltaPayload
	switch d := delta.Value.(type) {
	case *protocol.StreamAppendMarkdown:
		if d.Delta == "" || d.BlockID == "" {
			return errInvalid
		}
		key = streamKey{d.ConversationID, d.StreamID}
		out.Value = protocol.MessageStreamAppendMarkdown{
			MessageID: p.streams[key], ConversationID: d.ConversationID, BlockID: d.BlockID, Delta: d.Delta,
		}
	case *protocol.StreamUpsertBlock:
		if d.BlockID == "" || blockID(d.Block) != d.BlockID {
			return errInvalid
		}
		key = streamKey{d.ConversationID, d.StreamID}
		out.Value = protocol.MessageStreamUpsertBlock{
			MessageID: p.streams[key], ConversationID: d.ConversationID, BlockID: d.BlockID, Block: d.Block,
		}
	default:
		return errInvalid
	}
	if err := s.checkDeltaMembership(ctx, p, key); err != nil {
		return err
	}
	s.publish(ctx, convTopic(key.conversation), protocol.ClientMessageStreamDelta, out)
	return nil
}

func (s *Service) checkDeltaMembership(ctx context.Context, p *session, key streamKey) error {
	if key.id == "" || key.conversation == uuid.Nil {
		return errInvalid
	}
	id, ok := p.streams[key]
	if !ok {
		return errStream
	}
	// Membership can be revoked mid-stream, without disconnecting the Agent
	// from its other conversations.
	var member bool
	err := s.db.pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM conversation_members m
        JOIN agents a ON a.id = m.actor_id AND a.status = 'active'
        WHERE m.conversation_id = $1 AND m.actor_kind = 'agent' AND m.actor_id = $2)`,
		key.conversation, p.id).Scan(&member)
	if err != nil {
		return fmt.Errorf("check stream membership: %w", err)
	}
	if !member {
		return s.rejectStream(ctx, p, key, id)
	}
	return nil
}

func (s *Service) rejectStream(ctx context.Context, p *session, key streamKey, id uuid.UUID) error {
	if err := s.markFailed(ctx, p.id, []uuid.UUID{id}); err != nil {
		return err
	}
	delete(p.streams, key)
	return errMember
}

func (s *Service) endStream(ctx context.Context, p *session, end protocol.StreamEndPayload) error {
	if end.StreamID == "" || end.ConversationID == uuid.Nil ||
		(end.Status != protocol.StreamStatusFinal && end.Status != protocol.StreamStatusFailed) || !validBlocks(end.Blocks) {
		return errInvalid
	}
	key := streamKey{end.ConversationID, end.StreamID}
	id, ok := p.streams[key]
	if !ok {
		return errStream
	}
	// Tie membership and the final write to the same database statement.
	tag, err := s.db.pool.Exec(ctx, `UPDATE messages SET blocks = $4, plain_text = $5, status = $6,
        updated_at = clock_timestamp() WHERE id = $1 AND conversation_id = $2
        AND sender_kind = 'agent' AND sender_id = $3 AND status = 'streaming'
        AND EXISTS (SELECT FROM conversation_members m JOIN agents a ON a.id = m.actor_id
            WHERE m.conversation_id = $2 AND m.actor_kind = 'agent' AND m.actor_id = $3
              AND a.status = 'active' FOR SHARE OF m, a)`,
		id, key.conversation, p.id, end.Blocks, end.PlainText, end.Status)
	if err != nil {
		return fmt.Errorf("finalize Agent stream: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return s.rejectStream(ctx, p, key, id)
	}
	delete(p.streams, key)
	s.publish(ctx, convTopic(key.conversation), protocol.ClientMessageStreamEnd, protocol.MessageStreamEndPayload{
		MessageID: id, ConversationID: key.conversation, Blocks: end.Blocks, PlainText: end.PlainText, Status: end.Status,
	})
	return nil
}

func (s *Service) failStreams(ctx context.Context, p *session) {
	if len(p.streams) == 0 {
		return
	}
	ids := make([]uuid.UUID, 0, len(p.streams))
	for _, id := range p.streams {
		ids = append(ids, id)
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := s.markFailed(cleanup, p.id, ids); err != nil {
		slog.ErrorContext(ctx, "fail disconnected Agent streams", "agent", p.id, "error", err)
	}
	clear(p.streams)
}

func (s *Service) markFailed(ctx context.Context, agentID uuid.UUID, ids []uuid.UUID) error {
	rows, err := s.db.pool.Query(ctx, `UPDATE messages SET status = 'failed', updated_at = clock_timestamp()
        WHERE sender_kind = 'agent' AND sender_id = $1 AND id = ANY($2::uuid[]) AND status = 'streaming'
        RETURNING id AS message_id, conversation_id, status, blocks, plain_text`, agentID, ids)
	if err != nil {
		return fmt.Errorf("fail abandoned streams: %w", err)
	}
	ends, err := pgx.CollectRows(rows, pgx.RowToStructByName[protocol.MessageStreamEndPayload])
	if err != nil {
		return fmt.Errorf("read abandoned streams: %w", err)
	}
	for _, end := range ends {
		s.publish(ctx, convTopic(end.ConversationID), protocol.ClientMessageStreamEnd, end)
	}
	return nil
}
