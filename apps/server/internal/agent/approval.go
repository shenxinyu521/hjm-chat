package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (s *Service) CreateApprovalMessage(ctx context.Context, agentID uuid.UUID, req protocol.ApprovalRequestPayload) (protocol.Message, error) {
	if strings.TrimSpace(req.Title) == "" || valueOr(req.ApproveLabel, "approve") == "" || valueOr(req.RejectLabel, "reject") == "" {
		return protocol.Message{}, errInvalid
	}
	risk := valueOr(req.RiskLevel, protocol.RiskLevelMedium)
	switch risk {
	case protocol.RiskLevelLow, protocol.RiskLevelMedium, protocol.RiskLevelHigh:
	default:
		return protocol.Message{}, errInvalid
	}
	approvalID := uuid.New()
	card := protocol.ActionCardBlock{
		ID: approvalID.String(), ApprovalID: approvalID, Title: req.Title,
		Description: req.Description, Target: req.Target, DiffPreview: req.DiffPreview,
		RiskLevel: risk, Status: protocol.ApprovalStatusPending,
		ApproveLabel: req.ApproveLabel, RejectLabel: req.RejectLabel,
	}
	msg, _, err := s.appendMessage(ctx, agentID, protocol.MessageSendPayload{
		ConversationID: req.ConversationID, ClientMsgID: req.ClientMsgID, PlainText: &req.Title,
		Blocks: protocol.MessageBlocks{{Value: card}},
	}, protocol.MessageStatusFinal, func(tx pgx.Tx, messageID uuid.UUID) error {
		if req.Payload == nil {
			req.Payload = map[string]any{}
		}
		_, err := tx.Exec(ctx, `INSERT INTO agent_approvals
            (id, message_id, conversation_id, agent_id, title, description, target, diff_preview,
             risk_level, status, payload, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11)`,
			approvalID, messageID, req.ConversationID, agentID, req.Title,
			valueOr(req.Description, ""), valueOr(req.Target, ""), valueOr(req.DiffPreview, ""),
			risk, req.Payload, req.ExpiresAt)
		if err != nil {
			return fmt.Errorf("insert approval: %w", err)
		}
		return nil
	})
	return msg, err
}

// DecideApproval is shared by REST and the client WebSocket gateway. The
// private data is kept outside protocol.Approval even inside the transaction.
func (s *Service) DecideApproval(ctx context.Context, userID, approvalID uuid.UUID, decision protocol.ApprovalDecision, ip string) (protocol.Approval, error) {
	if decision != protocol.ApprovalDecisionApproved && decision != protocol.ApprovalDecisionRejected {
		return protocol.Approval{}, errInvalid
	}
	var a protocol.Approval
	var private map[string]any
	err := pgx.BeginFunc(ctx, s.db.pool, func(tx pgx.Tx) error {
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT to_jsonb(a) - 'payload', a.payload FROM agent_approvals a
            WHERE a.id = $1 FOR UPDATE`, approvalID).Scan(&a, &raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return failure(http.StatusNotFound, "approval_not_found", "Approval not found")
		}
		if err != nil {
			return fmt.Errorf("lock approval: %w", err)
		}
		var member bool
		err = tx.QueryRow(ctx, `SELECT true FROM conversation_members m
            JOIN users u ON u.id = m.actor_id AND u.status = 'active'
            WHERE m.conversation_id = $1 AND m.actor_kind = 'human' AND m.actor_id = $2
            FOR SHARE OF m, u`, a.ConversationID, userID).Scan(&member)
		if errors.Is(err, pgx.ErrNoRows) {
			return errMember
		}
		if err != nil {
			return fmt.Errorf("check approval membership: %w", err)
		}
		switch a.Status {
		case protocol.ApprovalStatusExpired:
			return errExpired
		case protocol.ApprovalStatusPending:
		default:
			return errDecided
		}

		// Use the database clock *after* waiting for both locks. All three
		// updated fields must agree even at the instant of expiration.
		err = tx.QueryRow(ctx, `WITH instant AS (SELECT clock_timestamp() AS at)
            UPDATE agent_approvals a SET
                status = CASE WHEN expires_at <= instant.at THEN 'expired' ELSE $2::text END,
                decided_by = CASE WHEN expires_at <= instant.at THEN NULL ELSE $3::uuid END,
                decided_at = CASE WHEN expires_at <= instant.at THEN NULL ELSE instant.at END
            FROM instant WHERE a.id = $1 AND a.status = 'pending'
            RETURNING a.status, a.decided_by, a.decided_at`, a.ID, decision, userID).
			Scan(&a.Status, &a.DecidedBy, &a.DecidedAt)
		if err != nil {
			return fmt.Errorf("update approval: %w", err)
		}
		if err := updateCard(ctx, tx, a); err != nil {
			return err
		}
		if a.Status == protocol.ApprovalStatusExpired {
			// Commit the expiration before reporting it as a conflict.
			return nil
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decoder.Decode(&private); err != nil {
			return fmt.Errorf("read approval payload: %w", err)
		}
		return audit(ctx, tx, userID, "approval."+string(decision), "approval", approvalID, ip)
	})
	if err != nil {
		return protocol.Approval{}, fmt.Errorf("decide approval: %w", err)
	}
	s.publishApproval(ctx, a)
	if a.Status == protocol.ApprovalStatusExpired {
		return protocol.Approval{}, errExpired
	}
	s.deliver(context.WithoutCancel(ctx), a.AgentID, protocol.AgentEventApprovalDecided, protocol.EventApprovalDecidedPayload{
		ApprovalID: a.ID, Decision: decision, DecidedBy: userID, Payload: private,
	})
	return a, nil
}

func updateCard(ctx context.Context, tx pgx.Tx, a protocol.Approval) error {
	var blocks protocol.MessageBlocks
	err := tx.QueryRow(ctx, `SELECT blocks FROM messages WHERE id = $1 AND conversation_id = $2
        AND sender_kind = 'agent' AND sender_id = $3 FOR UPDATE`, a.MessageID, a.ConversationID, a.AgentID).Scan(&blocks)
	if err != nil {
		return fmt.Errorf("lock approval message: %w", err)
	}
	for _, block := range blocks {
		if card, ok := block.Value.(*protocol.ActionCardBlock); ok && card.ApprovalID == a.ID {
			card.Status = a.Status
			if _, err := tx.Exec(ctx, `UPDATE messages SET blocks = $2, updated_at = clock_timestamp()
                WHERE id = $1`, a.MessageID, blocks); err != nil {
				return fmt.Errorf("update approval card: %w", err)
			}
			return nil
		}
	}
	return errors.New("approval message is missing its action card")
}

func (s *Service) publishApproval(ctx context.Context, a protocol.Approval) {
	s.publish(ctx, convTopic(a.ConversationID), protocol.ClientApprovalUpdated, protocol.ApprovalUpdatedPayload{Approval: a})
}
