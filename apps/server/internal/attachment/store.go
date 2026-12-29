package attachment

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

type store struct{ pool *pgxpool.Pool }

// Storage coordinates never appear in the public Attachment DTO.
type record struct {
	protocol.Attachment
	key, digest string
}

func (db store) requireMember(ctx context.Context, conversationID, userID uuid.UUID) error {
	var ok bool
	err := db.pool.QueryRow(ctx, `SELECT EXISTS (
        SELECT 1 FROM conversation_members m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN users u ON u.id = m.actor_id
        WHERE m.conversation_id = $1 AND m.actor_kind = 'human' AND m.actor_id = $2
          AND c.disbanded_at IS NULL AND u.status = 'active'
    )`, conversationID, userID).Scan(&ok)
	if err != nil {
		return fmt.Errorf("check attachment membership: %w", err)
	}
	if !ok {
		return errForbidden
	}
	return nil
}

func (db store) insert(ctx context.Context, a *record) error {
	// Recheck under row locks at publication time. Membership may have been
	// revoked during Put, which must not hold a database transaction open.
	err := db.pool.QueryRow(ctx, `INSERT INTO attachments
        (id, uploader_id, conversation_id, kind, filename, mime_type, size_bytes, sha256, storage_key, width, height)
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
        WHERE $3::uuid IS NULL OR EXISTS (
            SELECT 1 FROM conversation_members m
            JOIN conversations c ON c.id = m.conversation_id
            JOIN users u ON u.id = m.actor_id
            WHERE m.conversation_id = $3 AND m.actor_kind = 'human' AND m.actor_id = $2
              AND c.disbanded_at IS NULL AND u.status = 'active'
            FOR SHARE OF c, m, u
        )
        RETURNING created_at`, a.ID, a.UploaderID, a.ConversationID, a.Kind, a.Filename,
		a.MIMEType, a.SizeBytes, a.digest, a.key, a.Width, a.Height).Scan(&a.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return errForbidden
	}
	if err != nil {
		return fmt.Errorf("insert attachment: %w", err)
	}
	return nil
}

func (db store) lookup(ctx context.Context, id uuid.UUID) (record, error) {
	var a record
	err := db.pool.QueryRow(ctx, `SELECT id, uploader_id, conversation_id, kind, filename,
        mime_type, size_bytes, sha256, storage_key FROM attachments WHERE id = $1`, id).
		Scan(&a.ID, &a.UploaderID, &a.ConversationID, &a.Kind, &a.Filename,
			&a.MIMEType, &a.SizeBytes, &a.digest, &a.key)
	if errors.Is(err, pgx.ErrNoRows) {
		return record{}, errNotFound
	}
	if err != nil {
		return record{}, fmt.Errorf("lookup attachment: %w", err)
	}
	return a, nil
}
