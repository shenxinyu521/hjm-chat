package db

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
)

// Each test owns a fresh schema. The connection is guarded before dialing;
// no fallback to the application's DATABASE_URL or cleanup of public tables.
func isolatedPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn, err := config.TestDatabaseURL()
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal("invalid test URL")
	}
	schema := "hjm_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	params := u.Query()
	params.Set("hjm.test_schema", schema)
	params.Set("search_path", schema+",public")
	u.RawQuery = params.Encode()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	pool, err := Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	var database string
	if err := pool.QueryRow(ctx, "SELECT current_database()").Scan(&database); err != nil {
		t.Fatal(err)
	}
	if database != strings.TrimPrefix(u.Path, "/") || !strings.HasSuffix(database, "_test") {
		t.Fatal("refusing to run migrations outside the selected test database")
	}
	if _, err := pool.Exec(ctx, `DO $$ BEGIN
        EXECUTE format('CREATE SCHEMA %I', current_setting('hjm.test_schema'));
    END $$`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		if _, err := pool.Exec(cleanup, `DO $$ BEGIN
            IF current_schema() <> current_setting('hjm.test_schema')
                OR current_setting('hjm.test_schema') !~ '^hjm_test_[0-9a-f]{32}$'
            THEN RAISE EXCEPTION 'unexpected test schema'; END IF;
            EXECUTE format('DROP SCHEMA %I CASCADE', current_setting('hjm.test_schema'));
        END $$`); err != nil {
			t.Errorf("clean up test schema: %v", err)
		}
	})
	var active string
	if err := pool.QueryRow(ctx, "SELECT current_schema()").Scan(&active); err != nil || active != schema {
		t.Fatalf("unexpected search path: %q, %v", active, err)
	}
	t.Logf("PostgreSQL database %s, isolated schema %s", database, schema)
	return pool
}

func TestMigrateTwice(t *testing.T) {
	pool := isolatedPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	var first time.Time
	for run := 1; run <= 2; run++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatalf("migration run %d: %v", run, err)
		}
		var tables []string
		if err := pool.QueryRow(ctx, `SELECT array_agg(tablename::text ORDER BY tablename)
            FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'`).Scan(&tables); err != nil {
			t.Fatal(err)
		}
		expected := []string{"agent_approvals", "agents", "audit_logs", "conversation_members", "conversations",
			"friendships", "invite_codes", "messages", "refresh_sessions", "system_settings", "users"}
		if !slices.Equal(tables, expected) {
			t.Fatalf("expected eleven business tables, got %v", tables)
		}
		var applied time.Time
		var entries, extensions, defaults int
		if err := pool.QueryRow(ctx, `SELECT count(*), min(applied_at) FROM schema_migrations`).
			Scan(&entries, &applied); err != nil {
			t.Fatal(err)
		}
		if run == 1 {
			first = applied
		}
		if entries != 1 || !applied.Equal(first) {
			t.Fatalf("migration ledger changed: %d entries at %v", entries, applied)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_extension WHERE extname IN ('citext','pgcrypto')`).
			Scan(&extensions); err != nil || extensions != 2 {
			t.Fatalf("expected both extensions, got %d: %v", extensions, err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM system_settings
            WHERE key = 'registration_mode' AND value = '{"mode":"open"}'::jsonb`).Scan(&defaults); err != nil || defaults != 1 {
			t.Fatalf("missing registration default: %d, %v", defaults, err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE system_settings SET value = '{"mode":"invite_only"}' WHERE key = 'registration_mode'`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	var mode string
	if err := pool.QueryRow(ctx, `SELECT value->>'mode' FROM system_settings WHERE key = 'registration_mode'`).
		Scan(&mode); err != nil || mode != "invite_only" {
		t.Fatalf("operator setting overwritten: %q, %v", mode, err)
	}
}

func TestConcurrentMigrationsAndRollback(t *testing.T) {
	pool := isolatedPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const workers = 8
	results := make(chan error, workers)
	start := make(chan struct{})
	var group sync.WaitGroup
	for range workers {
		group.Go(func() { <-start; results <- Migrate(ctx, pool) })
	}
	close(start)
	group.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}

	changed := fstest.MapFS{"0001_init.sql": {Data: []byte("SELECT 1")}}
	if err := migrate(ctx, pool, changed); err == nil || !strings.Contains(err.Error(), "checksum changed") {
		t.Fatalf("applied migration change was not detected: %v", err)
	}
	broken := fstest.MapFS{"0002_failure.sql": {Data: []byte("CREATE TABLE rollback_probe (id INT); SELECT 1/0;")}}
	err := migrate(ctx, pool, broken)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "22012" {
		t.Fatalf("expected a division by zero, got %v", err)
	}
	var entries int
	var rolledBack bool
	if err := pool.QueryRow(ctx, `SELECT count(*), to_regclass('rollback_probe') IS NULL FROM schema_migrations`).
		Scan(&entries, &rolledBack); err != nil || entries != 1 || !rolledBack {
		t.Fatalf("transaction did not roll back: entries=%d, rolledBack=%v, err=%v", entries, rolledBack, err)
	}
}

func TestIntegrityConstraints(t *testing.T) {
	pool := isolatedPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	reject := func(state, query string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, query, args...)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != state {
			t.Fatalf("expected SQLSTATE %s, got %v", state, err)
		}
	}
	const addUser = `INSERT INTO users (id, username, email, display_name, password_hash)
        VALUES ($1, $2, $3, 'Test', 'fixture_hash')`
	a, b := uuid.New(), uuid.New()
	exec(addUser, a, "user_a", "a@example.invalid")
	exec(addUser, b, "user_b", "b@example.invalid")
	reject("23505", addUser, uuid.New(), "User_A", "c@example.invalid")
	reject("23514", addUser, uuid.New(), "x", "c@example.invalid")
	reject("23514", `UPDATE system_settings SET value = '{"mode":"invalid"}' WHERE key = 'registration_mode'`)
	const addFriend = `INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending')`
	exec(addFriend, a, b)
	reject("23505", addFriend, b, a)
	reject("23514", addFriend, a, a)
	const addAgent = `INSERT INTO agents (id, owner_user_id, handle, display_name, token_prefix, token_hash)
        VALUES ($1, $2, $3, 'Test', 'fixture', repeat('a', 64))`
	agent := uuid.New()
	reject("23514", addAgent, agent, a, "Uppercase")
	exec(addAgent, agent, a, "test-agent")

	c, other, m := uuid.New(), uuid.New(), uuid.New()
	const dm = `INSERT INTO conversations (id, kind, direct_key, created_by) VALUES ($1, 'dm', $2, $3)`
	key := "dm:" + min(a.String(), b.String()) + ":" + max(a.String(), b.String())
	exec(dm, c, key, a)
	reject("23505", dm, uuid.New(), key, b)
	exec(`INSERT INTO conversations (id, kind, created_by) VALUES ($1, 'group', $2)`, other, a)
	const add = `INSERT INTO messages (id, conversation_id, seq, sender_kind, sender_id, client_msg_id, blocks)
        VALUES ($1, $2, $3, 'human', $4, $5, '[]')`
	exec(add, m, c, 1, a, "client-1")
	reject("23505", add, uuid.New(), c, 1, b, "client-2")
	reject("23505", add, uuid.New(), c, 2, a, "client-1")
	exec(add, uuid.New(), c, 2, b, "client-1")
	exec(add, uuid.New(), c, 3, a, nil)
	exec(add, uuid.New(), c, 4, a, nil)
	reject("23514", add, uuid.New(), c, 5, nil, nil)
	reject("23514", `UPDATE messages SET status='unknown' WHERE id=$1`, m)
	reject("23503", `INSERT INTO messages (conversation_id,seq,sender_kind,reply_to_message_id,blocks)
        VALUES ($1,1,'system',$2,'[]')`, other, m)
	const approve = `INSERT INTO agent_approvals (conversation_id,message_id,agent_id,title) VALUES ($1,$2,$3,'review')`
	reject("23503", approve, other, m, agent)
	exec(approve, c, m, agent)
	reject("23514", `UPDATE agent_approvals SET status='approved' WHERE message_id=$1`, m)
	exec(`DELETE FROM conversations WHERE id=$1`, c)
	var empty bool
	if err := pool.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM messages)
        AND NOT EXISTS (SELECT FROM agent_approvals)`).Scan(&empty); err != nil || !empty {
		t.Fatalf("missing cascade: empty=%v, err=%v", empty, err)
	}
}
