package agent

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type store struct{ pool *pgxpool.Pool }

func (db store) listAgents(ctx context.Context, userID uuid.UUID) ([]protocol.Agent, error) {
	// v1 has no visibility flag. Every active Agent is discoverable, including
	// those in shared conversations. Inactive Agents are private to their owner.
	rows, err := db.pool.Query(ctx, `SELECT id, owner_user_id, handle, display_name, description,
        avatar_url, mode, status, capabilities, token_prefix, last_seen_at, created_at, updated_at
        FROM agents WHERE owner_user_id = $1 OR status = 'active'
        ORDER BY created_at DESC, id`, userID)
	if err != nil {
		return nil, fmt.Errorf("list Agents: %w", err)
	}
	agents, err := pgx.CollectRows(rows, pgx.RowToStructByName[protocol.Agent])
	if err != nil {
		return nil, fmt.Errorf("read Agents: %w", err)
	}
	return agents, nil
}

func (db store) createAgent(ctx context.Context, owner uuid.UUID, req protocol.CreateAgentRequest, prefix, hash string) (protocol.Agent, error) {
	var a protocol.Agent
	err := db.pool.QueryRow(ctx, `INSERT INTO agents
        (owner_user_id, handle, display_name, description, avatar_url, mode, capabilities, token_prefix, token_hash)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING to_jsonb(agents) - 'token_hash'`, owner, req.Handle, req.DisplayName,
		valueOr(req.Description, ""), valueOr(req.AvatarURL, ""), valueOr(req.Mode, protocol.AgentModeReverseWS),
		valueOr(req.Capabilities, protocol.AgentCapabilities{}), prefix, hash).Scan(&a)
	if err != nil {
		return protocol.Agent{}, fmt.Errorf("create Agent: %w", err)
	}
	return a, nil
}

func lockOwned(ctx context.Context, tx pgx.Tx, userID, agentID uuid.UUID) (protocol.AgentStatus, error) {
	var owner uuid.UUID
	var status protocol.AgentStatus
	err := tx.QueryRow(ctx, `SELECT owner_user_id, status FROM agents WHERE id = $1 FOR UPDATE`, agentID).Scan(&owner, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errAgent
	}
	if err != nil {
		return "", fmt.Errorf("lock Agent: %w", err)
	}
	if owner != userID {
		return "", errOwner
	}
	return status, nil
}

func (db store) updateAgent(ctx context.Context, userID, agentID uuid.UUID, req protocol.UpdateAgentRequest) (protocol.Agent, error) {
	var a protocol.Agent
	err := pgx.BeginFunc(ctx, db.pool, func(tx pgx.Tx) error {
		status, err := lockOwned(ctx, tx, userID, agentID)
		if err != nil {
			return err
		}
		if status == protocol.AgentStatusRevoked {
			return errRevoked
		}
		return tx.QueryRow(ctx, `UPDATE agents SET
            display_name = COALESCE($2, display_name), description = COALESCE($3, description),
            avatar_url = COALESCE($4, avatar_url), capabilities = COALESCE($5, capabilities),
            status = COALESCE($6, status), updated_at = clock_timestamp()
            WHERE id = $1 RETURNING to_jsonb(agents) - 'token_hash'`,
			agentID, req.DisplayName, req.Description, req.AvatarURL, req.Capabilities, req.Status).Scan(&a)
	})
	if err != nil {
		return protocol.Agent{}, fmt.Errorf("update Agent: %w", err)
	}
	return a, nil
}

func audit(ctx context.Context, tx pgx.Tx, actor uuid.UUID, action, targetType string, target uuid.UUID, ip string) error {
	_, err := tx.Exec(ctx, `INSERT INTO audit_logs (actor_kind, actor_id, action, target_type, target_id, ip_address)
        VALUES ('human', $1, $2, $3, $4, $5)`, actor, action, targetType, target.String(), ip)
	if err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

func (db store) rotateToken(ctx context.Context, userID, agentID uuid.UUID, prefix, hash, ip string) (protocol.Agent, error) {
	var a protocol.Agent
	err := pgx.BeginFunc(ctx, db.pool, func(tx pgx.Tx) error {
		status, err := lockOwned(ctx, tx, userID, agentID)
		if err != nil {
			return err
		}
		if status == protocol.AgentStatusRevoked {
			return errRevoked
		}
		if err := tx.QueryRow(ctx, `UPDATE agents SET token_prefix = $2, token_hash = $3,
            updated_at = clock_timestamp() WHERE id = $1 RETURNING to_jsonb(agents) - 'token_hash'`,
			agentID, prefix, hash).Scan(&a); err != nil {
			return fmt.Errorf("replace token: %w", err)
		}
		return audit(ctx, tx, userID, "agent.token.rotate", "agent", agentID, ip)
	})
	if err != nil {
		return protocol.Agent{}, fmt.Errorf("rotate Agent token: %w", err)
	}
	return a, nil
}

func (db store) deleteAgent(ctx context.Context, userID, agentID uuid.UUID, ip string) ([]protocol.Approval, error) {
	var expired []protocol.Approval
	err := pgx.BeginFunc(ctx, db.pool, func(tx pgx.Tx) error {
		if _, err := lockOwned(ctx, tx, userID, agentID); err != nil {
			return err
		}
		// agent_approvals.agent_id has a restrictive FK. Keep the public
		// messages and audit history, retire pending cards and erase private data.
		rows, err := tx.Query(ctx, `DELETE FROM agent_approvals WHERE agent_id = $1
            RETURNING to_jsonb(agent_approvals) - 'payload'`, agentID)
		if err != nil {
			return fmt.Errorf("remove approvals: %w", err)
		}
		removed, err := pgx.CollectRows(rows, pgx.RowTo[protocol.Approval])
		if err != nil {
			return fmt.Errorf("read removed approvals: %w", err)
		}
		for _, a := range removed {
			if a.Status != protocol.ApprovalStatusPending {
				continue
			}
			a.Status = protocol.ApprovalStatusExpired
			if err := updateCard(ctx, tx, a); err != nil {
				return err
			}
			expired = append(expired, a)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE actor_kind = 'agent' AND actor_id = $1`, agentID); err != nil {
			return fmt.Errorf("remove Agent memberships: %w", err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM agents WHERE id = $1`, agentID); err != nil {
			return fmt.Errorf("remove Agent: %w", err)
		}
		return audit(ctx, tx, userID, "agent.delete", "agent", agentID, ip)
	})
	if err != nil {
		return nil, fmt.Errorf("delete Agent: %w", err)
	}
	return expired, nil
}

func (db store) authenticate(ctx context.Context, prefix, hash string) (protocol.Agent, error) {
	rows, err := db.pool.Query(ctx, `SELECT id, token_hash FROM agents WHERE token_prefix = $1`, prefix)
	if err != nil {
		return protocol.Agent{}, fmt.Errorf("find Agent token: %w", err)
	}
	defer rows.Close()
	// Prefixes are indexed but not unique. Compare every full digest in this bucket.
	var match uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		var digest string
		if err := rows.Scan(&id, &digest); err != nil {
			return protocol.Agent{}, fmt.Errorf("read Agent token: %w", err)
		}
		if subtle.ConstantTimeCompare([]byte(digest), []byte(hash)) == 1 {
			match = id
		}
	}
	if err := rows.Err(); err != nil {
		return protocol.Agent{}, fmt.Errorf("iterate Agent tokens: %w", err)
	}
	if match == uuid.Nil {
		return protocol.Agent{}, errToken
	}
	var a protocol.Agent
	// A concurrent revocation/rotation between lookup and update must win.
	err = db.pool.QueryRow(ctx, `UPDATE agents SET last_seen_at = clock_timestamp()
        WHERE id = $1 AND token_hash = $2 AND status = 'active'
        RETURNING to_jsonb(agents) - 'token_hash'`, match, hash).Scan(&a)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.Agent{}, errToken
	}
	if err != nil {
		return protocol.Agent{}, fmt.Errorf("authenticate Agent: %w", err)
	}
	return a, nil
}

func (db store) checkToken(ctx context.Context, id uuid.UUID, hash string) error {
	var ok bool
	err := db.pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM agents
        WHERE id = $1 AND status = 'active' AND token_hash = $2)`, id, hash).Scan(&ok)
	if err != nil {
		return fmt.Errorf("recheck Agent token: %w", err)
	}
	if !ok {
		return errToken
	}
	return nil
}

func (db store) setCapabilities(ctx context.Context, id uuid.UUID, c protocol.AgentCapabilities) error {
	tag, err := db.pool.Exec(ctx, `UPDATE agents SET capabilities = $2, updated_at = clock_timestamp()
        WHERE id = $1 AND status = 'active'`, id, c)
	if err != nil {
		return fmt.Errorf("update Agent capabilities: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errToken
	}
	return nil
}
