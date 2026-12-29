package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func (s *Store) SearchUsers(ctx context.Context, userID uuid.UUID, query string) ([]protocol.PublicUser, error) {
	return list[protocol.PublicUser](ctx, s.pool, `SELECT id,username,display_name,avatar_url FROM users
        WHERE id<>$1 AND status='active' AND
        (strpos(lower(username::text),lower($2))>0 OR strpos(lower(display_name),lower($2))>0)
        ORDER BY username,id LIMIT 100`, userID, query)
}

func (s *Store) Friends(ctx context.Context, userID uuid.UUID) ([]protocol.PublicUser, error) {
	return list[protocol.PublicUser](ctx, s.pool, `SELECT u.id,u.username,u.display_name,u.avatar_url
        FROM friendships f JOIN users u ON u.id=CASE WHEN f.requester_id=$1 THEN f.addressee_id ELSE f.requester_id END
        WHERE (f.requester_id=$1 OR f.addressee_id=$1) AND f.status='accepted' ORDER BY u.display_name,u.id`, userID)
}

func (s *Store) FriendRequests(ctx context.Context, userID uuid.UUID) ([]protocol.FriendRequest, error) {
	return list[protocol.FriendRequest](ctx, s.pool, `SELECT to_jsonb(f) AS friendship,
        jsonb_build_object('id',a.id,'username',a.username,'display_name',a.display_name,'avatar_url',a.avatar_url) AS requester,
        jsonb_build_object('id',b.id,'username',b.username,'display_name',b.display_name,'avatar_url',b.avatar_url) AS addressee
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
