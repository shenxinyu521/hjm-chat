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
		err = allocateNumber(ctx, tx, "users_chat_no_uidx", chatPools, first, func(sp pgx.Tx, no string) error {
			name := in.Username
			if name == "" {
				name = "u_" + no
			}
			err := sp.QueryRow(ctx, `INSERT INTO users (chat_no,username,email,display_name,password_hash,role)
                VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (username) DO NOTHING
                RETURNING id,chat_no,username,email,display_name,avatar_url,bio,role,status,created_at,updated_at`,
				no, name, in.Email, in.DisplayName, in.PasswordHash, role).
				Scan(&user.ID, &user.ChatNo, &user.Username, &user.Email, &user.DisplayName, &user.AvatarURL, &user.Bio,
					&user.Role, &user.Status, &user.CreatedAt, &user.UpdatedAt)
			if errors.Is(err, pgx.ErrNoRows) {
				// A reassigned number may have left its u_<number> name in use.
				if in.Username == "" {
					return errGeneratedNameTaken
				}
				return ErrConflict
			}
			return err
		})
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
        WHERE chat_no=$1 OR username=$1::citext OR email=$1::citext
        ORDER BY (chat_no=$1) DESC LIMIT 1`, identifier).Scan(&id, &hash)
	return id, hash, dbError("find credentials", err)
}

func (s *Store) Login(ctx context.Context, id uuid.UUID, session NewSession) (protocol.User, error) {
	return s.login(ctx, id, session, nil)
}

// LoginVerified rechecks the hash under the user lock so a password change
// cannot race the (intentionally out-of-transaction) Argon2 verification.
func (s *Store) LoginVerified(ctx context.Context, id uuid.UUID, session NewSession, verifiedHash string) (protocol.User, error) {
	return s.login(ctx, id, session, &verifiedHash)
}

func (s *Store) login(ctx context.Context, id uuid.UUID, session NewSession, verifiedHash *string) (protocol.User, error) {
	return transact(ctx, s, "log in", func(tx pgx.Tx) (protocol.User, error) {
		user, err := one[protocol.User](ctx, tx, `SELECT id,chat_no,username,email,display_name,avatar_url,bio,role,status,created_at,updated_at
            FROM users WHERE id=$1 AND ($2::text IS NULL OR password_hash=$2) FOR SHARE`, id, verifiedHash)
		if errors.Is(err, ErrNotFound) && verifiedHash != nil {
			return user, ErrSession
		}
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
	user, _, err := s.RotateSessionWithID(ctx, oldHash, next)
	return user, err
}

// RotateSessionWithID identifies the replaced session in the same UPDATE
// that consumes the one-use refresh token.
func (s *Store) RotateSessionWithID(ctx context.Context, oldHash string, next NewSession) (protocol.User, uuid.UUID, error) {
	var previous uuid.UUID
	user, err := transact(ctx, s, "rotate session", func(tx pgx.Tx) (protocol.User, error) {
		// Lock the user before the session, in the same order as suspension.
		user, err := one[protocol.User](ctx, tx, `SELECT u.id,u.chat_no,u.username,u.email,u.display_name,u.avatar_url,u.bio,u.role,u.status,u.created_at,u.updated_at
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
            RETURNING id,device_name`, oldHash).Scan(&previous, &next.DeviceName)
		if errors.Is(err, pgx.ErrNoRows) {
			return user, ErrSession
		}
		if err != nil {
			return user, fmt.Errorf("revoke prior session: %w", err)
		}
		return user, insertSession(ctx, tx, user.ID, next)
	})
	if err != nil {
		return protocol.User{}, uuid.Nil, err
	}
	return user, previous, nil
}

func (s *Store) Logout(ctx context.Context, tokenHash string) error {
	_, _, err := s.RevokeRefreshToken(ctx, tokenHash)
	return err
}

// RevokeRefreshToken returns the owner and device for a targeted disconnect.
func (s *Store) RevokeRefreshToken(ctx context.Context, tokenHash string) (uuid.UUID, uuid.UUID, error) {
	var userID, sessionID uuid.UUID
	err := s.pool.QueryRow(ctx, `UPDATE refresh_sessions SET revoked_at=now()
        WHERE token_hash=$1 AND revoked_at IS NULL RETURNING user_id,id`, tokenHash).Scan(&userID, &sessionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, uuid.Nil, nil
	}
	return userID, sessionID, dbError("revoke session", err)
}

// SessionUser resolves role and status from PostgreSQL, even for a valid JWT.
func (s *Store) SessionUser(ctx context.Context, userID, sessionID uuid.UUID) (protocol.User, error) {
	user, err := one[protocol.User](ctx, s.pool, `SELECT u.id,u.chat_no,u.username,u.email,u.display_name,u.avatar_url,u.bio,u.role,u.status,u.created_at,u.updated_at
        FROM users u JOIN refresh_sessions r ON r.user_id=u.id
        WHERE u.id=$1 AND r.id=$2 AND r.revoked_at IS NULL AND r.expires_at>clock_timestamp()`, userID, sessionID)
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

func (s *Store) UpdateProfile(ctx context.Context, userID uuid.UUID, in protocol.UpdateProfileRequest) (protocol.User, error) {
	return one[protocol.User](ctx, s.pool, `UPDATE users SET display_name=COALESCE($2,display_name),
        bio=COALESCE($3,bio),avatar_url=COALESCE($4,avatar_url),updated_at=now()
        WHERE id=$1 AND status='active'
        RETURNING id,chat_no,username,email,display_name,avatar_url,bio,role,status,created_at,updated_at`,
		userID, in.DisplayName, in.Bio, in.AvatarURL)
}

func (s *Store) PasswordHash(ctx context.Context, userID uuid.UUID) (string, error) {
	var hash string
	err := s.pool.QueryRow(ctx, "SELECT password_hash FROM users WHERE id=$1 AND status='active'", userID).Scan(&hash)
	return hash, dbError("read current password hash", err)
}

// ChangePassword returns exactly the devices revoked by this commit. A later
// successful login should never be disconnected by a delayed notification.
func (s *Store) ChangePassword(ctx context.Context, userID, currentID uuid.UUID, oldHash, newHash string) ([]uuid.UUID, error) {
	return transact(ctx, s, "change password", func(tx pgx.Tx) ([]uuid.UUID, error) {
		tag, err := tx.Exec(ctx, `UPDATE users SET password_hash=$3,updated_at=now()
            WHERE id=$1 AND status='active' AND password_hash=$2`, userID, oldHash, newHash)
		if err != nil {
			return nil, fmt.Errorf("replace password hash: %w", err)
		}
		if tag.RowsAffected() != 1 {
			return nil, ErrSession
		}
		// Follow the user -> session lock order used by refresh and suspension.
		var active bool
		err = tx.QueryRow(ctx, `SELECT true FROM refresh_sessions WHERE user_id=$1 AND id=$2
            AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`, userID, currentID).Scan(&active)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrSession
		}
		if err != nil {
			return nil, fmt.Errorf("check current device: %w", err)
		}
		rows, err := tx.Query(ctx, `UPDATE refresh_sessions SET revoked_at=now()
            WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL AND expires_at>clock_timestamp() RETURNING id`, userID, currentID)
		if err != nil {
			return nil, fmt.Errorf("revoke other devices: %w", err)
		}
		return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	})
}

func (s *Store) ListSessions(ctx context.Context, userID, currentID uuid.UUID) ([]protocol.SessionInfo, error) {
	return list[protocol.SessionInfo](ctx, s.pool, `SELECT id,device_name,expires_at,created_at,id=$2 AS is_current
        FROM refresh_sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
        ORDER BY is_current DESC,created_at DESC,id`, userID, currentID)
}

func (s *Store) RevokeSession(ctx context.Context, userID, id uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `UPDATE refresh_sessions SET revoked_at=now()
        WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`, userID, id)
	if err != nil {
		return dbError("revoke device", err)
	}
	if tag.RowsAffected() != 1 {
		return ErrNotFound
	}
	return nil
}
