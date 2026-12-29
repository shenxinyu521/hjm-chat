package db

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/migrations"
)

const migrationLock int64 = 0x484a4d43484154 // HJMCHAT
var migrationName = regexp.MustCompile(`^([0-9]{4})_[a-z0-9_]+\.sql$`)

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return migrate(ctx, pool, migrations.Files)
}

func migrate(ctx context.Context, pool *pgxpool.Pool, files fs.FS) error {
	entries, err := fs.ReadDir(files, ".") // lexical order by fixed-width version
	if err != nil {
		return fmt.Errorf("list migrations: %w", err)
	}
	previous := ""
	for _, entry := range entries {
		name := entry.Name()
		parts := migrationName.FindStringSubmatch(name)
		if entry.IsDir() || parts == nil || parts[1] == previous {
			return fmt.Errorf("invalid or duplicate migration version: %s", name)
		}
		previous = parts[1]
		sql, err := fs.ReadFile(files, name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		err = pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
			return apply(ctx, tx, parts[1], sql)
		})
		if err != nil {
			return fmt.Errorf("migrate %s: %w", name, err)
		}
	}
	return nil
}

func apply(ctx context.Context, tx pgx.Tx, version string, sql []byte) error {
	// Lock before creating the ledger, including the first concurrent startup.
	// A transaction-scoped lock cannot leak into an idle pooled connection.
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", migrationLock); err != nil {
		return fmt.Errorf("lock migrations: %w", err)
	}
	if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`); err != nil {
		return fmt.Errorf("create migration ledger: %w", err)
	}
	checksum := fmt.Sprintf("%x", sha256.Sum256(sql))
	var stored string
	err := tx.QueryRow(ctx, "SELECT checksum FROM schema_migrations WHERE version = $1", version).Scan(&stored)
	switch err {
	case nil:
		if stored != checksum {
			return fmt.Errorf("checksum changed for applied migration %s", version)
		}
		return nil
	case pgx.ErrNoRows:
		// Only SQL embedded at build time reaches this statement.
	default:
		return fmt.Errorf("read migration ledger: %w", err)
	}
	if _, err := tx.Exec(ctx, string(sql)); err != nil {
		return fmt.Errorf("execute SQL: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`, version, checksum); err != nil {
		return fmt.Errorf("record migration: %w", err)
	}
	return nil
}
