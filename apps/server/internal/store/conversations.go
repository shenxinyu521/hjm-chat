package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (s *Store) Conversations(ctx context.Context, userID uuid.UUID) ([]protocol.Conversation, error) {
	return list[protocol.Conversation](ctx, s.pool, `SELECT c.id,c.kind,c.title,c.avatar_url,c.direct_key,c.created_by,
        c.last_seq,c.last_message_at,c.created_at,c.updated_at,
        (SELECT jsonb_agg(m ORDER BY m.joined_at,m.actor_kind,m.actor_id)
            FROM conversation_members m WHERE m.conversation_id=c.id) AS members
        FROM conversations c JOIN conversation_members me ON me.conversation_id=c.id
        WHERE me.actor_kind='human' AND me.actor_id=$1
        ORDER BY COALESCE(c.last_message_at,c.created_at) DESC,c.id`, userID)
}

func (s *Store) ConversationIDs(ctx context.Context, userID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := s.pool.Query(ctx, `SELECT conversation_id FROM conversation_members
        WHERE actor_kind='human' AND actor_id=$1`, userID)
	if err != nil {
		return nil, dbError("query subscriptions", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	return ids, dbError("read subscriptions", err)
}

func members(ctx context.Context, tx pgx.Tx, id uuid.UUID) ([]protocol.ConversationMember, error) {
	return list[protocol.ConversationMember](ctx, tx, `SELECT conversation_id,actor_kind,actor_id,role,agent_context_policy,last_read_seq,joined_at
        FROM conversation_members WHERE conversation_id=$1 ORDER BY joined_at,actor_kind,actor_id`, id)
}

// Check the polymorphic references in one statement. The caller rolls back the
// entire transaction (including any valid additions) if even one actor is invalid.
func addActors(ctx context.Context, tx pgx.Tx, id, owner uuid.UUID, actors []protocol.Actor) error {
	var valid bool
	err := tx.QueryRow(ctx, `WITH requested AS (
        SELECT DISTINCT actor_kind,actor_id FROM jsonb_to_recordset($1::jsonb) AS a(actor_kind text,actor_id uuid)
    ), eligible AS (
        SELECT r.* FROM requested r
        LEFT JOIN users u ON r.actor_kind='human' AND u.id=r.actor_id AND u.status='active'
        LEFT JOIN agents a ON r.actor_kind='agent' AND a.id=r.actor_id AND a.status='active'
        WHERE u.id IS NOT NULL OR a.id IS NOT NULL
    ), added AS (
        INSERT INTO conversation_members (conversation_id,actor_kind,actor_id,role)
        SELECT $2,actor_kind,actor_id,CASE WHEN actor_kind='human' AND actor_id=$3 THEN 'owner' ELSE 'member' END
        FROM eligible ON CONFLICT DO NOTHING
    )
    SELECT (SELECT count(*) FROM requested)=(SELECT count(*) FROM eligible)`, actors, id, owner).Scan(&valid)
	if err != nil {
		return dbError("insert members", err)
	}
	if !valid {
		return ErrInvalid
	}
	return nil
}

func (s *Store) Direct(ctx context.Context, userID uuid.UUID, peer protocol.Actor) (protocol.Conversation, error) {
	return transact(ctx, s, "find or create direct conversation", func(tx pgx.Tx) (protocol.Conversation, error) {
		var c protocol.Conversation
		var kind protocol.ConversationKind
		var key string
		me, other := userID.String(), peer.ActorID.String()
		switch peer.ActorKind {
		case protocol.ActorKindHuman:
			if userID == peer.ActorID {
				return c, ErrInvalid
			}
			kind = protocol.ConversationKindDM
			key = "dm:" + min(me, other) + ":" + max(me, other)
			var active int
			var blocked bool
			err := tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE id IN ($1,$2) AND status='active'),
                EXISTS(SELECT FROM friendships WHERE status='blocked' AND
                    LEAST(requester_id,addressee_id)=LEAST($1::uuid,$2::uuid)
                    AND GREATEST(requester_id,addressee_id)=GREATEST($1::uuid,$2::uuid))`, userID, peer.ActorID).Scan(&active, &blocked)
			if err != nil {
				return c, fmt.Errorf("check direct participants: %w", err)
			}
			if active != 2 {
				return c, ErrNotFound
			}
			if blocked {
				return c, ErrForbidden
			}
		case protocol.ActorKindAgent:
			kind = protocol.ConversationKindAgentDM
			key = "agent_dm:" + me + ":" + other
			var active bool
			if err := tx.QueryRow(ctx, `SELECT status='active' FROM agents WHERE id=$1 FOR SHARE`, peer.ActorID).Scan(&active); err != nil {
				return c, err
			}
			if !active {
				return c, ErrForbidden
			}
		default:
			return c, ErrInvalid
		}
		c, err := one[protocol.Conversation](ctx, tx, `INSERT INTO conversations (kind,direct_key,created_by)
            VALUES ($1,$2,$3) ON CONFLICT (direct_key) DO NOTHING RETURNING id,kind,title,avatar_url,direct_key,
            created_by,last_seq,last_message_at,created_at,updated_at,NULL::jsonb AS members`, kind, key, userID)
		if errors.Is(err, ErrNotFound) {
			// A separate statement observes the winner of a concurrent insert.
			c, err = one[protocol.Conversation](ctx, tx, `SELECT id,kind,title,avatar_url,direct_key,created_by,
                last_seq,last_message_at,created_at,updated_at,NULL::jsonb AS members FROM conversations WHERE direct_key=$1`, key)
		} else if err == nil {
			err = addActors(ctx, tx, c.ID, userID, []protocol.Actor{{ActorKind: protocol.ActorKindHuman, ActorID: userID}, peer})
		}
		if err != nil {
			return c, err
		}
		c.Members, err = members(ctx, tx, c.ID)
		return c, err
	})
}

func (s *Store) CreateGroup(ctx context.Context, userID uuid.UUID, in protocol.CreateGroupRequest) (protocol.Conversation, error) {
	return transact(ctx, s, "create group", func(tx pgx.Tx) (protocol.Conversation, error) {
		c, err := one[protocol.Conversation](ctx, tx, `INSERT INTO conversations (kind,title,avatar_url,created_by)
            VALUES ('group',$1,COALESCE($2,''),$3)
            RETURNING id,kind,title,avatar_url,direct_key,created_by,last_seq,last_message_at,created_at,updated_at,NULL::jsonb AS members`,
			in.Title, in.AvatarURL, userID)
		if err != nil {
			return c, err
		}
		actors := append([]protocol.Actor{{ActorKind: protocol.ActorKindHuman, ActorID: userID}}, in.Members...)
		if err = addActors(ctx, tx, c.ID, userID, actors); err != nil {
			return c, err
		}
		c.Members, err = members(ctx, tx, c.ID)
		return c, err
	})
}

// All membership mutations and sends lock the conversation before reading
// membership. A statement after the lock sees committed removals and role changes.
func lockConversation(ctx context.Context, tx pgx.Tx, id uuid.UUID) (protocol.ConversationKind, error) {
	var kind protocol.ConversationKind
	err := tx.QueryRow(ctx, "SELECT kind FROM conversations WHERE id=$1 FOR UPDATE", id).Scan(&kind)
	return kind, dbError("lock conversation", err)
}

func groupAccess(ctx context.Context, tx pgx.Tx, id, userID uuid.UUID, leaving bool) (protocol.Role, error) {
	kind, err := lockConversation(ctx, tx, id)
	if err != nil {
		return "", err
	}
	if kind != protocol.ConversationKindGroup {
		return "", ErrForbidden
	}
	var role protocol.Role
	err = tx.QueryRow(ctx, `SELECT role FROM conversation_members
        WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=$2`, id, userID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrForbidden
	}
	if err != nil {
		return "", fmt.Errorf("check group role: %w", err)
	}
	if !leaving && role != protocol.RoleOwner && role != protocol.RoleAdmin {
		return "", ErrForbidden
	}
	return role, nil
}

func (s *Store) AddMembers(ctx context.Context, id, userID uuid.UUID, actors []protocol.Actor) ([]protocol.ConversationMember, error) {
	return transact(ctx, s, "add group members", func(tx pgx.Tx) ([]protocol.ConversationMember, error) {
		if _, err := groupAccess(ctx, tx, id, userID, false); err != nil {
			return nil, err
		}
		if err := addActors(ctx, tx, id, uuid.Nil, actors); err != nil {
			return nil, err
		}
		return members(ctx, tx, id)
	})
}

func (s *Store) RemoveMember(ctx context.Context, id, userID uuid.UUID, target protocol.Actor) error {
	_, err := transact(ctx, s, "remove group member", func(tx pgx.Tx) (struct{}, error) {
		var done struct{}
		leaving := target.ActorKind == protocol.ActorKindHuman && target.ActorID == userID
		role, err := groupAccess(ctx, tx, id, userID, leaving)
		if err != nil {
			return done, err
		}
		var removed protocol.Role
		err = tx.QueryRow(ctx, `DELETE FROM conversation_members WHERE conversation_id=$1 AND actor_kind=$2 AND actor_id=$3
            RETURNING role`, id, target.ActorKind, target.ActorID).Scan(&removed)
		if err != nil {
			return done, err
		}
		if removed == protocol.RoleOwner && role != protocol.RoleOwner {
			return done, ErrForbidden
		}
		if leaving && removed == protocol.RoleOwner {
			// Prefer an existing admin, then the longest-standing active human.
			_, err = tx.Exec(ctx, `UPDATE conversation_members SET role='owner'
                WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=(
                    SELECT m.actor_id FROM conversation_members m JOIN users u ON m.actor_id=u.id
                    WHERE m.conversation_id=$1 AND m.actor_kind='human' AND u.status='active'
                    ORDER BY (m.role='admin') DESC,m.joined_at,m.actor_id LIMIT 1)`, id)
		}
		return done, err
	})
	return err
}

func (s *Store) UpdateAgentPolicy(ctx context.Context, id, userID, agentID uuid.UUID, policy protocol.AgentContextPolicy) (protocol.ConversationMember, error) {
	return transact(ctx, s, "update agent policy", func(tx pgx.Tx) (protocol.ConversationMember, error) {
		if _, err := groupAccess(ctx, tx, id, userID, false); err != nil {
			return protocol.ConversationMember{}, err
		}
		return one[protocol.ConversationMember](ctx, tx, `UPDATE conversation_members SET agent_context_policy=$3
            WHERE conversation_id=$1 AND actor_kind='agent' AND actor_id=$2
            RETURNING conversation_id,actor_kind,actor_id,role,agent_context_policy,last_read_seq,joined_at`, id, agentID, policy)
	})
}
