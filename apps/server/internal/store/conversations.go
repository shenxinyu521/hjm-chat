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
	return list[protocol.Conversation](ctx, s.pool, `SELECT c.id,c.kind,c.group_no,c.title,c.avatar_url,c.direct_key,c.created_by,
        c.announcement,c.disbanded_at,c.last_seq,c.last_message_at,c.created_at,c.updated_at,
        (SELECT jsonb_agg(jsonb_build_object(
            'conversation_id', m.conversation_id, 'actor_kind', m.actor_kind, 'actor_id', m.actor_id,
            'role', m.role, 'agent_context_policy', m.agent_context_policy, 'last_read_seq', m.last_read_seq,
            'joined_at', m.joined_at, 'is_pinned', m.is_pinned, 'pinned_at', m.pinned_at, 'is_muted', m.is_muted
        ) ORDER BY m.joined_at,m.actor_kind,m.actor_id)
            FROM conversation_members m WHERE m.conversation_id=c.id) AS members
        FROM conversations c JOIN conversation_members me ON me.conversation_id=c.id
        WHERE me.actor_kind='human' AND me.actor_id=$1
            AND NOT (me.hidden_before_seq>0 AND c.last_seq<=me.hidden_before_seq)
        ORDER BY me.is_pinned DESC,me.pinned_at DESC NULLS LAST,COALESCE(c.last_message_at,c.created_at) DESC,c.id`, userID)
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
	return list[protocol.ConversationMember](ctx, tx, `SELECT conversation_id,actor_kind,actor_id,role,agent_context_policy,last_read_seq,joined_at,
        is_pinned,pinned_at,is_muted
        FROM conversation_members WHERE conversation_id=$1 ORDER BY joined_at,actor_kind,actor_id`, id)
}

// Called after authorization inside the mutation transaction. The snapshot
// includes hidden chats and also works after the last human leaves a group.
func conversation(ctx context.Context, tx pgx.Tx, id uuid.UUID) (protocol.Conversation, error) {
	c, err := one[protocol.Conversation](ctx, tx, `SELECT id,kind,group_no,title,avatar_url,announcement,disbanded_at,direct_key,
        created_by,last_seq,last_message_at,created_at,updated_at FROM conversations WHERE id=$1`, id)
	if err != nil {
		return c, err
	}
	c.Members, err = members(ctx, tx, id)
	return c, err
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

func dmKey(left, right uuid.UUID) string {
	a, b := left.String(), right.String()
	return "dm:" + min(a, b) + ":" + max(a, b)
}

func (s *Store) Direct(ctx context.Context, userID uuid.UUID, peer protocol.Actor) (protocol.Conversation, error) {
	return transact(ctx, s, "find or create direct conversation", func(tx pgx.Tx) (protocol.Conversation, error) {
		var c protocol.Conversation
		var kind protocol.ConversationKind
		var key string
		switch peer.ActorKind {
		case protocol.ActorKindHuman:
			if userID == peer.ActorID {
				return c, ErrInvalid
			}
			kind = protocol.ConversationKindDM
			key = dmKey(userID, peer.ActorID)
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
				return c, ErrBlocked
			}
		case protocol.ActorKindAgent:
			kind = protocol.ConversationKindAgentDM
			key = "agent_dm:" + userID.String() + ":" + peer.ActorID.String()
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
		err := tx.QueryRow(ctx, `INSERT INTO conversations (kind,direct_key,created_by)
            VALUES ($1,$2,$3) ON CONFLICT (direct_key) DO NOTHING RETURNING id`, kind, key, userID).Scan(&c.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			// A separate statement observes the winner of a concurrent insert.
			err = tx.QueryRow(ctx, "SELECT id FROM conversations WHERE direct_key=$1", key).Scan(&c.ID)
		} else if err == nil {
			err = addActors(ctx, tx, c.ID, userID, []protocol.Actor{{ActorKind: protocol.ActorKindHuman, ActorID: userID}, peer})
		}
		if err != nil {
			return c, err
		}
		return conversation(ctx, tx, c.ID)
	})
}

func (s *Store) CreateGroup(ctx context.Context, userID uuid.UUID, in protocol.CreateGroupRequest) (protocol.Conversation, error) {
	return transact(ctx, s, "create group", func(tx pgx.Tx) (protocol.Conversation, error) {
		var c protocol.Conversation
		err := allocateNumber(ctx, tx, "conversations_group_no_uidx", groupPools, false, func(sp pgx.Tx, no string) error {
			return sp.QueryRow(ctx, `INSERT INTO conversations (kind,group_no,title,avatar_url,created_by)
                VALUES ('group',$1,$2,COALESCE($3,''),$4) RETURNING id`, no, in.Title, in.AvatarURL, userID).Scan(&c.ID)
		})
		if err != nil {
			return c, err
		}
		actors := append([]protocol.Actor{{ActorKind: protocol.ActorKindHuman, ActorID: userID}}, in.Members...)
		if err = addActors(ctx, tx, c.ID, userID, actors); err != nil {
			return c, err
		}
		return conversation(ctx, tx, c.ID)
	})
}

func memberRole(ctx context.Context, q queryer, conversationID, userID uuid.UUID) (protocol.Role, error) {
	// In a transaction, prevent removal until all authorized work is done.
	var role protocol.Role
	err := q.QueryRow(ctx, `SELECT m.role FROM conversation_members m JOIN users u ON m.actor_id=u.id
        WHERE m.conversation_id=$1 AND m.actor_kind='human' AND m.actor_id=$2 AND u.status='active'
        FOR KEY SHARE OF m`, conversationID, userID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrForbidden
	}
	return role, dbError("check conversation membership", err)
}

func (s *Store) CheckMember(ctx context.Context, conversationID, userID uuid.UUID) error {
	_, err := memberRole(ctx, s.pool, conversationID, userID)
	return err
}

type conversationAccess struct {
	kind      protocol.ConversationKind
	role      protocol.Role
	disbanded bool
}

func (a conversationAccess) moderator() bool {
	return a.kind == protocol.ConversationKindGroup && (a.role == protocol.RoleOwner || a.role == protocol.RoleAdmin)
}

// Read membership in a fresh statement after locking the conversation, so
// concurrent removals and role changes take effect before authorization.
// Only members may learn whether the group was disbanded.
func lockConversation(ctx context.Context, tx pgx.Tx, id, userID uuid.UUID) (conversationAccess, error) {
	var a conversationAccess
	err := tx.QueryRow(ctx, "SELECT kind,disbanded_at IS NOT NULL FROM conversations WHERE id=$1 FOR UPDATE", id).
		Scan(&a.kind, &a.disbanded)
	if err != nil {
		return a, dbError("lock conversation", err)
	}
	a.role, err = memberRole(ctx, tx, id, userID)
	return a, err
}

func (s *Store) AddMembers(ctx context.Context, id, userID uuid.UUID, actors []protocol.Actor) ([]protocol.ConversationMember, error) {
	c, err := s.AddGroupMembers(ctx, id, userID, actors)
	return c.Members, err
}

func (s *Store) AddGroupMembers(ctx context.Context, id, userID uuid.UUID, actors []protocol.Actor) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "add group members", protocol.RoleAdmin, func(tx pgx.Tx, _ protocol.Role) error {
		return addActors(ctx, tx, id, uuid.Nil, actors)
	})
}

// RemoveMember preserves the original store API's automatic succession.
// New callers use RemoveGroupMember, which requires explicit ownership transfer.
func (s *Store) RemoveMember(ctx context.Context, id, userID uuid.UUID, target protocol.Actor) error {
	_, err := s.removeMember(ctx, id, userID, target)
	return err
}

func (s *Store) RemoveGroupMember(ctx context.Context, id, userID uuid.UUID, target protocol.Actor) (protocol.Conversation, error) {
	if target.ActorKind == protocol.ActorKindHuman && target.ActorID == userID {
		return s.LeaveConversation(ctx, id, userID)
	}
	return s.removeMember(ctx, id, userID, target)
}

func (s *Store) removeMember(ctx context.Context, id, userID uuid.UUID, target protocol.Actor) (protocol.Conversation, error) {
	leaving := target.ActorKind == protocol.ActorKindHuman && target.ActorID == userID
	required := protocol.RoleAdmin
	if leaving {
		required = protocol.RoleMember
	}
	return s.changeGroup(ctx, id, userID, "remove group member", required, func(tx pgx.Tx, role protocol.Role) error {
		var removed protocol.Role
		err := tx.QueryRow(ctx, `DELETE FROM conversation_members WHERE conversation_id=$1 AND actor_kind=$2 AND actor_id=$3
            RETURNING role`, id, target.ActorKind, target.ActorID).Scan(&removed)
		if err != nil {
			return err
		}
		if removed == protocol.RoleOwner && role != protocol.RoleOwner {
			return ErrForbidden
		}
		if leaving && removed == protocol.RoleOwner {
			// Prefer an existing admin, then the longest-standing active human.
			tag, err := tx.Exec(ctx, `UPDATE conversation_members SET role='owner'
                WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=(
                    SELECT m.actor_id FROM conversation_members m JOIN users u ON m.actor_id=u.id
                    WHERE m.conversation_id=$1 AND m.actor_kind='human' AND u.status='active'
                    ORDER BY (m.role='admin') DESC,m.joined_at,m.actor_id LIMIT 1)`, id)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return disband(ctx, tx, id)
			}
		}
		return nil
	})
}

func (s *Store) UpdateAgentPolicy(ctx context.Context, id, userID, agentID uuid.UUID, policy protocol.AgentContextPolicy) (protocol.ConversationMember, error) {
	c, err := s.UpdateGroupAgentPolicy(ctx, id, userID, agentID, policy)
	if err != nil {
		return protocol.ConversationMember{}, err
	}
	return FindMember(c, protocol.ActorKindAgent, agentID)
}

func FindMember(c protocol.Conversation, kind protocol.ActorKind, id uuid.UUID) (protocol.ConversationMember, error) {
	for _, m := range c.Members {
		if m.ActorKind == kind && m.ActorID == id {
			return m, nil
		}
	}
	return protocol.ConversationMember{}, ErrNotFound
}

func (s *Store) UpdateGroupAgentPolicy(ctx context.Context, id, userID, agentID uuid.UUID, policy protocol.AgentContextPolicy) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "update agent policy", protocol.RoleAdmin, func(tx pgx.Tx, _ protocol.Role) error {
		tag, err := tx.Exec(ctx, `UPDATE conversation_members SET agent_context_policy=$3
            WHERE conversation_id=$1 AND actor_kind='agent' AND actor_id=$2`, id, agentID, policy)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrNotFound
		}
		return nil
	})
}

// The caller publishes the returned snapshot only after this transaction
// commits. All role checks observe a fresh snapshot after the row lock.
func (s *Store) changeGroup(ctx context.Context, id, userID uuid.UUID, op string, required protocol.Role, apply func(pgx.Tx, protocol.Role) error) (protocol.Conversation, error) {
	return transact(ctx, s, op, func(tx pgx.Tx) (protocol.Conversation, error) {
		access, err := lockConversation(ctx, tx, id, userID)
		if err != nil {
			return protocol.Conversation{}, err
		}
		if access.kind != protocol.ConversationKindGroup {
			return protocol.Conversation{}, ErrForbidden
		}
		// Members may still leave a disbanded group.
		if access.disbanded && required != protocol.RoleMember {
			return protocol.Conversation{}, ErrDisbanded
		}
		if required == protocol.RoleOwner && access.role != protocol.RoleOwner ||
			required == protocol.RoleAdmin && !access.moderator() {
			return protocol.Conversation{}, ErrForbidden
		}
		if err := apply(tx, access.role); err != nil {
			return protocol.Conversation{}, err
		}
		return conversation(ctx, tx, id)
	})
}

func (s *Store) UpdateConversation(ctx context.Context, id, userID uuid.UUID, in protocol.UpdateConversationRequest) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "update group", protocol.RoleAdmin, func(tx pgx.Tx, _ protocol.Role) error {
		_, err := tx.Exec(ctx, `UPDATE conversations SET title=COALESCE($2,title),announcement=COALESCE($3,announcement),
            avatar_url=COALESCE($4,avatar_url),updated_at=now() WHERE id=$1`, id, in.Title, in.Announcement, in.AvatarURL)
		return err
	})
}

func (s *Store) UpdateMemberRole(ctx context.Context, id, userID, target uuid.UUID, role protocol.Role) (protocol.Conversation, error) {
	if role != protocol.RoleMember && role != protocol.RoleAdmin {
		return protocol.Conversation{}, ErrInvalid
	}
	return s.changeGroup(ctx, id, userID, "update group member role", protocol.RoleOwner, func(tx pgx.Tx, _ protocol.Role) error {
		if userID == target {
			return ErrForbidden
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_members SET role=$3
            WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=$2 AND role<>'owner'`, id, target, role)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrNotFound
		}
		return nil
	})
}

func (s *Store) TransferGroupOwner(ctx context.Context, id, userID, target uuid.UUID) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "transfer group ownership", protocol.RoleOwner, func(tx pgx.Tx, _ protocol.Role) error {
		if userID == target {
			return ErrInvalid
		}
		var active bool
		err := tx.QueryRow(ctx, `SELECT true FROM conversation_members m JOIN users u ON u.id=m.actor_id
            WHERE m.conversation_id=$1 AND m.actor_kind='human' AND m.actor_id=$2
              AND u.status='active' FOR SHARE OF u`, id, target).Scan(&active)
		if err != nil {
			return fmt.Errorf("check active successor: %w", err)
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_members SET role=CASE WHEN actor_id=$2 THEN 'admin' ELSE 'owner' END
            WHERE conversation_id=$1 AND actor_kind='human' AND actor_id IN ($2,$3)`, id, userID, target)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 2 {
			return ErrConflict
		}
		return nil
	})
}

func disband(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
	if _, err := tx.Exec(ctx, `UPDATE conversations SET disbanded_at=now(),updated_at=now()
        WHERE id=$1 AND disbanded_at IS NULL`, id); err != nil {
		return fmt.Errorf("mark disbanded: %w", err)
	}
	// The HAP gateway authorizes sends by Agent membership. Revoke that
	// capability while preserving human members' access to history.
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id=$1 AND actor_kind='agent'`, id); err != nil {
		return fmt.Errorf("detach group agents: %w", err)
	}
	return nil
}

func (s *Store) LeaveConversation(ctx context.Context, id, userID uuid.UUID) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "leave group", protocol.RoleMember, func(tx pgx.Tx, role protocol.Role) error {
		if role == protocol.RoleOwner {
			var others bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM conversation_members
                WHERE conversation_id=$1 AND actor_kind='human' AND actor_id<>$2)`, id, userID).Scan(&others); err != nil {
				return fmt.Errorf("check remaining humans: %w", err)
			}
			if others {
				return ErrConflict
			}
			if err := disband(ctx, tx, id); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id=$1 AND actor_kind='human' AND actor_id=$2`, id, userID)
		return err
	})
}

func (s *Store) DisbandGroup(ctx context.Context, id, userID uuid.UUID) (protocol.Conversation, error) {
	return s.changeGroup(ctx, id, userID, "disband group", protocol.RoleOwner, func(tx pgx.Tx, _ protocol.Role) error {
		return disband(ctx, tx, id)
	})
}

func (s *Store) UpdateConversationPreferences(ctx context.Context, id, userID uuid.UUID, in protocol.UpdateConversationPreferencesRequest) (protocol.Conversation, error) {
	return transact(ctx, s, "update conversation preferences", func(tx pgx.Tx) (protocol.Conversation, error) {
		// Serialize hide with sequence allocation. Disbanded history can
		// still be pinned, muted or hidden by an existing human member.
		if _, err := lockConversation(ctx, tx, id, userID); err != nil {
			return protocol.Conversation{}, err
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_members m SET
            is_pinned=COALESCE($3,m.is_pinned),
            pinned_at=CASE WHEN $3 IS TRUE THEN now() WHEN $3 IS FALSE THEN NULL ELSE m.pinned_at END,
            is_muted=COALESCE($4,m.is_muted),
            hidden_before_seq=CASE WHEN $5 IS TRUE THEN c.last_seq WHEN $5 IS FALSE THEN 0 ELSE m.hidden_before_seq END
            FROM conversations c WHERE c.id=$1 AND m.conversation_id=c.id AND m.actor_kind='human' AND m.actor_id=$2`,
			id, userID, in.IsPinned, in.IsMuted, in.Hide)
		if err != nil {
			return protocol.Conversation{}, err
		}
		if tag.RowsAffected() != 1 {
			return protocol.Conversation{}, ErrForbidden
		}
		return conversation(ctx, tx, id)
	})
}
