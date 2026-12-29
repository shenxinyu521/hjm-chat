package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

var ErrLastOwner = errors.New("cannot suspend the last active owner")

type AdminActor struct {
	ID uuid.UUID
	IP string
}

type auditEntry struct {
	action, targetType, targetID string
	metadata                     map[string]any
}

// Audit reads as well as mutations. A failed audit insert rolls back the
// operation; hooks only see successfully committed changes.
func adminTx[T any](ctx context.Context, s *Store, actor AdminActor, entry auditEntry, fn func(pgx.Tx) (T, error)) (T, error) {
	return transact(ctx, s, entry.action, func(tx pgx.Tx) (T, error) {
		var zero T
		var authorized bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM users WHERE id=$1
            AND status='active' AND role IN ('owner','admin'))`, actor.ID).Scan(&authorized); err != nil {
			return zero, fmt.Errorf("check admin: %w", err)
		}
		if !authorized {
			return zero, ErrForbidden
		}
		result, err := fn(tx)
		if err != nil {
			return zero, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO audit_logs (actor_kind,actor_id,action,target_type,target_id,metadata,ip_address)
            VALUES ('human',$1,$2,$3,$4,COALESCE($5::jsonb,'{}'::jsonb),$6)`,
			actor.ID, entry.action, entry.targetType, entry.targetID, entry.metadata, actor.IP)
		if err != nil {
			return zero, fmt.Errorf("append audit log: %w", err)
		}
		return result, nil
	})
}

func (s *Store) Overview(ctx context.Context, actor AdminActor) (protocol.AdminOverviewResponse, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.overview.read", targetType: "system", targetID: "overview"},
		func(tx pgx.Tx) (protocol.AdminOverviewResponse, error) {
			var out protocol.AdminOverviewResponse
			err := tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM users),
                (SELECT count(*) FROM messages WHERE created_at>=CURRENT_DATE AND created_at<CURRENT_DATE+1)`).
				Scan(&out.UserCount, &out.MessagesToday)
			return out, err
		})
}

// The total and page share a statement snapshot. An offset past the last
// record still returns the filtered total and a non-null empty array.
func (s *Store) AdminUsers(ctx context.Context, actor AdminActor, q protocol.AdminListUsersQuery) (protocol.AdminListUsersResponse, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.users.list", targetType: "user", targetID: "all"},
		func(tx pgx.Tx) (protocol.AdminListUsersResponse, error) {
			return one[protocol.AdminListUsersResponse](ctx, tx, `WITH filtered AS (
                SELECT id,chat_no,username,display_name,avatar_url,bio,email,role,status,created_at,updated_at FROM users
                WHERE ($1::text IS NULL OR strpos(chat_no,$1)>0 OR strpos(lower(username::text),lower($1))>0
                    OR strpos(lower(display_name),lower($1))>0 OR strpos(lower(email::text),lower($1))>0)
                AND ($2::text IS NULL OR status=$2)
            ), page AS (SELECT * FROM filtered ORDER BY created_at DESC,id LIMIT COALESCE($3,50) OFFSET COALESCE($4::bigint,0))
            SELECT (SELECT count(*) FROM filtered) AS total,
                COALESCE(jsonb_agg(page ORDER BY created_at DESC,id),'[]'::jsonb) AS users FROM page`, q.Q, q.Status, q.Limit, q.Offset)
		})
}

func (s *Store) AdminInvites(ctx context.Context, actor AdminActor, q protocol.AdminListInvitesQuery) (protocol.AdminListInvitesResponse, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.invites.list", targetType: "invite", targetID: "all"},
		func(tx pgx.Tx) (protocol.AdminListInvitesResponse, error) {
			return one[protocol.AdminListInvitesResponse](ctx, tx, `WITH page AS (
                SELECT code,created_by,max_uses,used_count,expires_at,created_at FROM invite_codes
                ORDER BY created_at DESC,code LIMIT COALESCE($1,50) OFFSET COALESCE($2::bigint,0))
            SELECT (SELECT count(*) FROM invite_codes) AS total,
                COALESCE(jsonb_agg(page ORDER BY created_at DESC,code),'[]'::jsonb) AS invites FROM page`, q.Limit, q.Offset)
		})
}

func (s *Store) AdminAgents(ctx context.Context, actor AdminActor, q protocol.AdminListAgentsQuery) (protocol.AdminListAgentsResponse, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.agents.list", targetType: "agent", targetID: "all"},
		func(tx pgx.Tx) (protocol.AdminListAgentsResponse, error) {
			return one[protocol.AdminListAgentsResponse](ctx, tx, `WITH filtered AS (
                SELECT id,owner_user_id,handle,display_name,description,avatar_url,mode,status,capabilities,
                    token_prefix,last_seen_at,created_at,updated_at FROM agents WHERE ($1::text IS NULL OR status=$1)
            ), page AS (SELECT * FROM filtered ORDER BY created_at DESC,id LIMIT COALESCE($2,50) OFFSET COALESCE($3::bigint,0))
            SELECT (SELECT count(*) FROM filtered) AS total,
                COALESCE(jsonb_agg(page ORDER BY created_at DESC,id),'[]'::jsonb) AS agents FROM page`, q.Status, q.Limit, q.Offset)
		})
}

func (s *Store) AuditLogs(ctx context.Context, actor AdminActor, q protocol.AdminListAuditLogsQuery) (protocol.AdminListAuditLogsResponse, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.audit_logs.list", targetType: "audit_log", targetID: "all"},
		func(tx pgx.Tx) (protocol.AdminListAuditLogsResponse, error) {
			return one[protocol.AdminListAuditLogsResponse](ctx, tx, `WITH filtered AS (
                SELECT id,actor_kind,actor_id,action,target_type,target_id,metadata,ip_address,created_at FROM audit_logs
                WHERE ($1::uuid IS NULL OR actor_id=$1) AND ($2::text IS NULL OR action=$2)
            ), page AS (SELECT * FROM filtered ORDER BY created_at DESC,id DESC LIMIT COALESCE($3,50) OFFSET COALESCE($4::bigint,0))
            SELECT (SELECT count(*) FROM filtered) AS total,
                COALESCE(jsonb_agg(page ORDER BY created_at DESC,id DESC),'[]'::jsonb) AS logs FROM page`, q.ActorID, q.Action, q.Limit, q.Offset)
		})
}

func (s *Store) AssignUserChatNo(ctx context.Context, actor AdminActor, id uuid.UUID, no string) (protocol.User, error) {
	entry := auditEntry{action: "admin.user.assign_chat_no", targetType: "user", targetID: id.String(),
		metadata: map[string]any{"new_chat_no": no}}
	return adminTx(ctx, s, actor, entry, func(tx pgx.Tx) (protocol.User, error) {
		var old string
		if err := tx.QueryRow(ctx, "SELECT chat_no FROM users WHERE id=$1 FOR UPDATE", id).Scan(&old); err != nil {
			return protocol.User{}, fmt.Errorf("lock user for number assignment: %w", err)
		}
		entry.metadata["old_chat_no"] = old
		return one[protocol.User](ctx, tx, `UPDATE users SET chat_no=$2,updated_at=now() WHERE id=$1
            RETURNING id,chat_no,username,email,display_name,avatar_url,bio,role,status,created_at,updated_at`, id, no)
	})
}

func (s *Store) SetUserStatus(ctx context.Context, actor AdminActor, id uuid.UUID, status protocol.UserStatus) (protocol.User, error) {
	action := "admin.user.activate"
	if status == protocol.UserStatusSuspended {
		action = "admin.user.suspend"
	}
	entry := auditEntry{action: action, targetType: "user", targetID: id.String(), metadata: map[string]any{"status": status}}
	return adminTx(ctx, s, actor, entry, func(tx pgx.Tx) (protocol.User, error) {
		var out protocol.User
		if status == protocol.UserStatusSuspended {
			// Lock all active owners in deterministic order to rule out two
			// simultaneous suspensions both observing another active owner.
			var last bool
			err := tx.QueryRow(ctx, `SELECT count(*)=1 AND bool_or(id=$1) FROM (
                SELECT id FROM users WHERE role='owner' AND status='active' ORDER BY id FOR UPDATE
                ) AS owners`, id).Scan(&last)
			if err != nil {
				return out, fmt.Errorf("lock active owners: %w", err)
			}
			if last {
				return out, ErrLastOwner
			}
		}
		out, err := one[protocol.User](ctx, tx, `UPDATE users SET status=$2,updated_at=now() WHERE id=$1
            RETURNING id,chat_no,username,email,display_name,avatar_url,bio,role,status,created_at,updated_at`, id, status)
		if err != nil {
			return out, err
		}
		if status == protocol.UserStatusSuspended {
			_, err = tx.Exec(ctx, "UPDATE refresh_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", id)
		}
		return out, err
	})
}

func (s *Store) CreateInvite(ctx context.Context, actor AdminActor, code string, in protocol.CreateInviteRequest) (protocol.InviteCode, error) {
	// Never copy a usable invitation code into the audit trail.
	entry := auditEntry{action: "admin.invite.create", targetType: "invite", targetID: fmt.Sprintf("%x", sha256.Sum256([]byte(code)))}
	return adminTx(ctx, s, actor, entry, func(tx pgx.Tx) (protocol.InviteCode, error) {
		return one[protocol.InviteCode](ctx, tx, `INSERT INTO invite_codes (code,created_by,max_uses,expires_at)
            VALUES ($1,$2,COALESCE($3,1),$4) RETURNING code,created_by,max_uses,used_count,expires_at,created_at`,
			code, actor.ID, in.MaxUses, in.ExpiresAt)
	})
}

func (s *Store) RevokeAgent(ctx context.Context, actor AdminActor, id uuid.UUID) (protocol.Agent, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.agent.revoke", targetType: "agent", targetID: id.String()},
		func(tx pgx.Tx) (protocol.Agent, error) {
			return one[protocol.Agent](ctx, tx, `UPDATE agents SET status='revoked',updated_at=now() WHERE id=$1
                RETURNING id,owner_user_id,handle,display_name,description,avatar_url,mode,status,capabilities,
                    token_prefix,last_seen_at,created_at,updated_at`, id)
		})
}

func (s *Store) Settings(ctx context.Context, actor AdminActor) (protocol.SystemSettings, error) {
	return adminTx(ctx, s, actor, auditEntry{action: "admin.settings.read", targetType: "setting", targetID: "registration_mode"},
		func(tx pgx.Tx) (protocol.SystemSettings, error) {
			return one[protocol.SystemSettings](ctx, tx, "SELECT value AS registration_mode FROM system_settings WHERE key='registration_mode'")
		})
}

func (s *Store) UpdateSettings(ctx context.Context, actor AdminActor, in protocol.UpdateSettingsRequest) (protocol.SystemSettings, error) {
	entry := auditEntry{action: "admin.settings.update", targetType: "setting", targetID: "registration_mode",
		metadata: map[string]any{"mode": in.RegistrationMode.Mode}}
	return adminTx(ctx, s, actor, entry, func(tx pgx.Tx) (protocol.SystemSettings, error) {
		return one[protocol.SystemSettings](ctx, tx, `UPDATE system_settings SET value=$1,updated_by=$2,updated_at=now()
            WHERE key='registration_mode' RETURNING value AS registration_mode`, in.RegistrationMode, actor.ID)
	})
}
