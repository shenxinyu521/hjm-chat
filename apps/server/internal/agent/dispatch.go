package agent

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

var mention = regexp.MustCompile(`@[A-Za-z0-9-]+`)

func mentions(text string) map[string]bool {
	handles := make(map[string]bool)
	for _, span := range mention.FindAllStringIndex(text, -1) {
		start, end := span[0], span[1]
		// Match whole handles, not e-mail domains, extended identifiers or
		// the first part of a longer handle. CJK punctuation needs no space.
		if start > 0 {
			before := text[start-1]
			if isIdentifierByte(before) || strings.ContainsRune(".+@", rune(before)) {
				continue
			}
		}
		if end < len(text) && (text[end] == '_' || text[end] == '.' && end+1 < len(text) && isIdentifierByte(text[end+1])) {
			continue
		}
		handles[strings.ToLower(text[start+1:end])] = true
	}
	return handles
}

func isIdentifierByte(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '_' || b == '-'
}

// DispatchMessage is called once for a newly committed human message.
// Do not subscribe Agents directly to the conversation bus: it also carries
// events they are not authorized to see.
func (g *Gateway) DispatchMessage(ctx context.Context, msg protocol.Message) {
	if msg.SenderKind != protocol.SenderKindHuman || msg.Status == protocol.MessageStatusRecalled || g.OnlineAgentCount() == 0 {
		return
	}
	if err := g.dispatch(ctx, msg); err != nil {
		slog.WarnContext(ctx, "dispatch human message to Agents", "message", msg.ID, "error", err)
	}
}

func (g *Gateway) dispatch(ctx context.Context, msg protocol.Message) error {
	rows, err := g.db.pool.Query(ctx, `SELECT a.id, a.handle, c.kind, m.agent_context_policy
        FROM conversation_members m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN agents a ON a.id = m.actor_id
        WHERE m.conversation_id = $1 AND m.actor_kind = 'agent' AND a.status = 'active'
            AND c.kind IN ('group', 'agent_dm')`, msg.ConversationID)
	if err != nil {
		return fmt.Errorf("query Agent members: %w", err)
	}
	defer rows.Close()
	handles := mentions(msg.PlainText)
	targets := make(map[uuid.UUID]bool)
	for rows.Next() {
		var id uuid.UUID
		var handle string
		var kind protocol.ConversationKind
		var policy protocol.AgentContextPolicy
		if err := rows.Scan(&id, &handle, &kind, &policy); err != nil {
			return fmt.Errorf("read Agent member: %w", err)
		}
		mentioned := handles[strings.ToLower(handle)]
		if (kind == protocol.ConversationKindAgentDM || policy == protocol.AgentContextPolicyFullChannel || mentioned) && g.sessions.get(id) != nil {
			targets[id] = mentioned
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate Agent members: %w", err)
	}
	if len(targets) == 0 {
		return nil
	}

	// Bound history by the triggering sequence, not wall clock. A delayed
	// dispatch must never include subsequent messages or recalled content.
	history, err := g.db.pool.Query(ctx, `SELECT id, conversation_id, seq, sender_kind, sender_id,
        client_msg_id, reply_to_message_id, status, blocks, plain_text, created_at, updated_at
        FROM messages WHERE conversation_id = $1 AND seq < $2 AND status = 'final'
        ORDER BY seq DESC LIMIT 12`, msg.ConversationID, msg.Seq)
	if err != nil {
		return fmt.Errorf("query Agent context: %w", err)
	}
	messages, err := pgx.CollectRows(history, pgx.RowToStructByName[protocol.Message])
	if err != nil {
		return fmt.Errorf("read Agent context: %w", err)
	}
	slices.Reverse(messages)
	for id, mentioned := range targets {
		g.deliver(ctx, id, protocol.AgentEventMessage, protocol.EventMessagePayload{
			Message: msg, Mentioned: mentioned, ContextMessages: messages,
		})
	}
	return nil
}
