package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// Only digests cross the persistence boundary.
type NewSession struct {
	ID         uuid.UUID
	TokenHash  string
	DeviceName string
	ExpiresAt  time.Time
}

type Registration struct {
	Username, Email, DisplayName string
	PasswordHash                 string
	InviteCode                   *string
	BootstrapAdminEmail          string
}

func insertSession(ctx context.Context, tx pgx.Tx, userID uuid.UUID, session NewSession) error {
	_, err := tx.Exec(ctx, `INSERT INTO refresh_sessions (id,user_id,token_hash,device_name,expires_at)
        VALUES ($1,$2,$3,$4,$5)`, session.ID, userID, session.TokenHash, session.DeviceName, session.ExpiresAt)
	return dbError("create session", err)
}

func (s *Store) Register(ctx context.Context, in Registration, session NewSession) (protocol.User, error) {
	return transact(ctx, s, "register", func(tx pgx.Tx) (protocol.User, error) {
		var user protocol.User
		var mode protocol.RegistrationMode
		// Serialize bootstrap and policy changes on the seeded settings row.
		// Check for users in a NEW statement after waiting for the row lock.
		err := tx.QueryRow(ctx, `SELECT value->>'mode' FROM system_settings
            WHERE key='registration_mode' FOR UPDATE`).Scan(&mode)
		if err != nil {
			return user, fmt.Errorf("lock registration policy: %w", err)
		}
		var first bool
		if err := tx.QueryRow(ctx, "SELECT NOT EXISTS (SELECT FROM users)").Scan(&first); err != nil {
			return user, fmt.Errorf("check bootstrap: %w", err)
		}
		role := protocol.RoleMember
		if first || (in.BootstrapAdminEmail != "" && strings.EqualFold(in.Email, in.BootstrapAdminEmail)) {
			role = protocol.RoleOwner
		}
		if mode == protocol.RegistrationModeInviteOnly && !first {
			tag, err := tx.Exec(ctx, `UPDATE invite_codes SET used_count=used_count+1
                WHERE code=$1 AND used_count<max_uses AND (expires_at IS NULL OR expires_at>clock_timestamp())`, in.InviteCode)
			if err != nil {
				return user, fmt.Errorf("consume invite: %w", err)
			}
			if tag.RowsAffected() != 1 {
				return user, ErrInvite
			}
		}
		user, err = one[protocol.User](ctx, tx, `INSERT INTO users (username,email,display_name,password_hash,role)
            VALUES ($1,$2,$3,$4,$5) RETURNING id,username,email,display_name,avatar_url,role,status,created_at,updated_at`,
			in.Username, in.Email, in.DisplayName, in.PasswordHash, role)
		if err != nil {
			return user, err
		}
		return user, insertSession(ctx, tx, user.ID, session)
	})
}

func (s *Store) Credentials(ctx context.Context, identifier string) (uuid.UUID, string, error) {
	var id uuid.UUID
	var hash string
	err := s.pool.QueryRow(ctx, `SELECT id,password_hash FROM users
        WHERE username=$1::citext OR email=$1::citext`, identifier).Scan(&id, &hash)
	return id, hash, dbError("find credentials", err)
}

func (s *Store) Login(ctx context.Context, id uuid.UUID, session NewSession) (protocol.User, error) {
	return transact(ctx, s, "log in", func(tx pgx.Tx) (protocol.User, error) {
		user, err := one[protocol.User](ctx, tx, `SELECT id,username,email,display_name,avatar_url,role,status,created_at,updated_at
            FROM users WHERE id=$1 FOR SHARE`, id)
		if err != nil {
			return user, err
		}
		if user.Status != protocol.UserStatusActive {
			return user, ErrSuspended
		}
		return user, insertSession(ctx, tx, id, session)
	})
}

func (s *Store) RotateSession(ctx context.Context, oldHash string, next NewSession) (protocol.User, error) {
	return transact(ctx, s, "rotate session", func(tx pgx.Tx) (protocol.User, error) {
		// Lock the user before the session, in the same order as suspension.
		user, err := one[protocol.User](ctx, tx, `SELECT u.id,u.username,u.email,u.display_name,u.avatar_url,u.role,u.status,u.created_at,u.updated_at
            FROM users u JOIN refresh_sessions r ON r.user_id=u.id
            WHERE r.token_hash=$1 AND r.revoked_at IS NULL AND r.expires_at>clock_timestamp() FOR SHARE OF u`, oldHash)
		if errors.Is(err, ErrNotFound) {
			return user, ErrSession
		}
		if err != nil {
			return user, err
		}
		if user.Status != protocol.UserStatusActive {
			return user, ErrSuspended
		}
		err = tx.QueryRow(ctx, `UPDATE refresh_sessions SET revoked_at=clock_timestamp()
            WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
            RETURNING device_name`, oldHash).Scan(&next.DeviceName)
		if errors.Is(err, pgx.ErrNoRows) {
			return user, ErrSession
		}
		if err != nil {
			return user, fmt.Errorf("revoke prior session: %w", err)
		}
		return user, insertSession(ctx, tx, user.ID, next)
	})
}

func (s *Store) Logout(ctx context.Context, tokenHash string) error {
	_, err := s.pool.Exec(ctx, `UPDATE refresh_sessions SET revoked_at=now()
        WHERE token_hash=$1 AND revoked_at IS NULL`, tokenHash)
	return dbError("revoke session", err)
}

// SessionUser resolves role and status from PostgreSQL, even for a valid JWT.
func (s *Store) SessionUser(ctx context.Context, userID, sessionID uuid.UUID) (protocol.User, error) {
	user, err := one[protocol.User](ctx, s.pool, `SELECT u.id,u.username,u.email,u.display_name,u.avatar_url,u.role,u.status,u.created_at,u.updated_at
        FROM users u JOIN refresh_sessions r ON r.user_id=u.id
        WHERE u.id=$1 AND r.id=$2 AND r.revoked_at IS NULL AND r.expires_at>now()`, userID, sessionID)
	if errors.Is(err, ErrNotFound) {
		return user, ErrSession
	}
	if err != nil {
		return user, err
	}
	if user.Status != protocol.UserStatusActive {
		return user, ErrSuspended
	}
	return user, nil
}
