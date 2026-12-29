package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (s *Store) SearchUsers(ctx context.Context, userID uuid.UUID, query string) ([]protocol.PublicUser, error) {
	// A substring search on generated u_<chat_no> aliases would expose the
	// same number prefixes the exact chat_no match is intended to protect.
	return list[protocol.PublicUser](ctx, s.pool, `SELECT id,chat_no,username,display_name,avatar_url,bio FROM users
        WHERE id<>$1 AND status='active' AND
        (chat_no=$2 OR strpos(lower(display_name),lower($2))>0
            OR (strpos(lower(username::text),lower($2))>0 AND
                (username::text !~ '^u_[1-9][0-9]{5,7}$' OR lower(username::text)=lower($2))))
        ORDER BY (chat_no=$2) DESC,username,id LIMIT 100`, userID, query)
}

func (s *Store) Friends(ctx context.Context, userID uuid.UUID) ([]protocol.PublicUser, error) {
	return list[protocol.PublicUser](ctx, s.pool, `SELECT u.id,u.chat_no,u.username,u.display_name,u.avatar_url,u.bio,
        CASE WHEN f.requester_id=$1 THEN f.requester_remark ELSE f.addressee_remark END AS remark
        FROM friendships f JOIN users u ON u.id=CASE WHEN f.requester_id=$1 THEN f.addressee_id ELSE f.requester_id END
        WHERE (f.requester_id=$1 OR f.addressee_id=$1) AND f.status='accepted' ORDER BY u.display_name,u.id`, userID)
}

func (s *Store) UpdateFriendRemark(ctx context.Context, userID, target uuid.UUID, remark string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE friendships
        SET requester_remark=CASE WHEN requester_id=$1 THEN $3 ELSE requester_remark END,
            addressee_remark=CASE WHEN addressee_id=$1 THEN $3 ELSE addressee_remark END,
            updated_at=now()
        WHERE status='accepted' AND ((requester_id=$1 AND addressee_id=$2)
            OR (requester_id=$2 AND addressee_id=$1))`, userID, target, remark)
	if err != nil {
		return dbError("update private remark", err)
	}
	if tag.RowsAffected() != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) RemoveFriend(ctx context.Context, userID, target uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM friendships WHERE status='accepted'
        AND ((requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1))`, userID, target)
	if err != nil {
		return dbError("remove friendship", err)
	}
	if tag.RowsAffected() != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) BlockUser(ctx context.Context, userID, target uuid.UUID) error {
	if userID == target {
		return ErrInvalid
	}
	_, err := transact(ctx, s, "block user", func(tx pgx.Tx) (struct{}, error) {
		var done struct{}
		var exists bool
		if err := tx.QueryRow(ctx, "SELECT true FROM users WHERE id=$1 FOR KEY SHARE", target).Scan(&exists); err != nil {
			return done, fmt.Errorf("find block target: %w", err)
		}
		// Serialize with the send check even when the pair has no friendship.
		if _, err := tx.Exec(ctx, "SELECT id FROM conversations WHERE direct_key=$1 FOR UPDATE", dmKey(userID, target)); err != nil {
			return done, fmt.Errorf("lock direct conversation: %w", err)
		}
		tag, err := tx.Exec(ctx, `INSERT INTO friendships (requester_id,addressee_id,status)
            VALUES ($1,$2,'blocked')
            ON CONFLICT (LEAST(requester_id,addressee_id),GREATEST(requester_id,addressee_id))
            DO UPDATE SET requester_id=EXCLUDED.requester_id,addressee_id=EXCLUDED.addressee_id,
                status='blocked',requester_remark='',addressee_remark='',
                updated_at=CASE WHEN friendships.status='blocked' THEN friendships.updated_at ELSE now() END
            WHERE friendships.status<>'blocked' OR friendships.requester_id=EXCLUDED.requester_id`, userID, target)
		if err != nil {
			return done, fmt.Errorf("record block: %w", err)
		}
		if tag.RowsAffected() != 1 {
			return done, ErrConflict
		}
		return done, nil
	})
	return err
}

func (s *Store) UnblockUser(ctx context.Context, userID, target uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM friendships WHERE requester_id=$1 AND addressee_id=$2
        AND status='blocked'`, userID, target)
	if err != nil {
		return dbError("unblock user", err)
	}
	if tag.RowsAffected() != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) BlockedUsers(ctx context.Context, userID uuid.UUID) ([]protocol.PublicUser, error) {
	return list[protocol.PublicUser](ctx, s.pool, `SELECT u.id,u.chat_no,u.username,u.display_name,u.avatar_url,u.bio
        FROM friendships f JOIN users u ON u.id=f.addressee_id
        WHERE f.requester_id=$1 AND f.status='blocked' ORDER BY f.updated_at DESC,u.id`, userID)
}

func (s *Store) FriendRequests(ctx context.Context, userID uuid.UUID) ([]protocol.FriendRequest, error) {
	return list[protocol.FriendRequest](ctx, s.pool, `SELECT jsonb_build_object('id',f.id,'requester_id',f.requester_id,'addressee_id',f.addressee_id,'status',f.status,'created_at',f.created_at,'updated_at',f.updated_at) AS friendship,
        jsonb_build_object('id',a.id,'chat_no',a.chat_no,'username',a.username,'display_name',a.display_name,'avatar_url',a.avatar_url,'bio',a.bio) AS requester,
        jsonb_build_object('id',b.id,'chat_no',b.chat_no,'username',b.username,'display_name',b.display_name,'avatar_url',b.avatar_url,'bio',b.bio) AS addressee
        FROM friendships f JOIN users a ON a.id=f.requester_id JOIN users b ON b.id=f.addressee_id
        WHERE (f.requester_id=$1 OR f.addressee_id=$1) AND f.status='pending'
        ORDER BY f.created_at DESC,f.id`, userID)
}

func (s *Store) RequestFriend(ctx context.Context, from, to uuid.UUID) (protocol.Friendship, error) {
	if from == to {
		return protocol.Friendship{}, ErrInvalid
	}
	return transact(ctx, s, "request friendship", func(tx pgx.Tx) (protocol.Friendship, error) {
		var active bool
		if err := tx.QueryRow(ctx, "SELECT status='active' FROM users WHERE id=$1 FOR SHARE", to).Scan(&active); err != nil {
			return protocol.Friendship{}, err
		}
		if !active {
			return protocol.Friendship{}, ErrNotFound
		}
		// Only a rejected pair can start a new request. Assign a fresh ID so
		// stale accept/reject commands cannot decide a later request.
		f, err := one[protocol.Friendship](ctx, tx, `INSERT INTO friendships (requester_id,addressee_id,status)
            VALUES ($1,$2,'pending')
            ON CONFLICT (LEAST(requester_id,addressee_id),GREATEST(requester_id,addressee_id))
            DO UPDATE SET id=EXCLUDED.id,requester_id=EXCLUDED.requester_id,addressee_id=EXCLUDED.addressee_id,
                status='pending',created_at=now(),updated_at=now()
            WHERE friendships.status='rejected'
            RETURNING id,requester_id,addressee_id,status,created_at,updated_at`, from, to)
		if errors.Is(err, ErrNotFound) {
			return f, ErrConflict
		}
		return f, err
	})
}

func (s *Store) DecideFriend(ctx context.Context, userID, requestID uuid.UUID, status protocol.FriendshipStatus) (protocol.Friendship, error) {
	if status != protocol.FriendshipStatusAccepted && status != protocol.FriendshipStatusRejected {
		return protocol.Friendship{}, ErrInvalid
	}
	return transact(ctx, s, "decide friendship", func(tx pgx.Tx) (protocol.Friendship, error) {
		f, err := one[protocol.Friendship](ctx, tx, `SELECT id,requester_id,addressee_id,status,created_at,updated_at
            FROM friendships WHERE id=$1 FOR UPDATE`, requestID)
		if err != nil {
			return f, err
		}
		if f.AddresseeID != userID {
			return protocol.Friendship{}, ErrForbidden
		}
		if f.Status != protocol.FriendshipStatusPending {
			return protocol.Friendship{}, ErrConflict
		}
		return one[protocol.Friendship](ctx, tx, `UPDATE friendships SET status=$2,updated_at=now()
            WHERE id=$1 RETURNING id,requester_id,addressee_id,status,created_at,updated_at`, requestID, status)
	})
}
