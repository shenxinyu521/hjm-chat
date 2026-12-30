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
	"github.com/hjm-chat/hjm-chat/apps/server/migrations"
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
	var first []time.Time
	for run := 1; run <= 2; run++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatalf("migration run %d: %v", run, err)
		}
		var tables []string
		if err := pool.QueryRow(ctx, `SELECT array_agg(tablename::text ORDER BY tablename)
            FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'`).Scan(&tables); err != nil {
			t.Fatal(err)
		}
		expected := []string{"agent_approvals", "agents", "attachments", "audit_logs", "conversation_members", "conversations",
			"friendships", "invite_codes", "message_reactions", "messages", "refresh_sessions", "system_settings", "users"}
		if !slices.Equal(tables, expected) {
			t.Fatalf("expected %d business tables, got %v", len(expected), tables)
		}
		var applied []time.Time
		var entries, extensions, defaults int
		if err := pool.QueryRow(ctx, `SELECT count(*), array_agg(applied_at ORDER BY version) FROM schema_migrations`).
			Scan(&entries, &applied); err != nil {
			t.Fatal(err)
		}
		if run == 1 {
			first = applied
		}
		if entries != 3 || !slices.EqualFunc(applied, first, time.Time.Equal) {
			t.Fatalf("migration ledger changed: %d entries at %v", entries, applied)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_extension WHERE extname IN ('citext','pgcrypto','pg_trgm')`).
			Scan(&extensions); err != nil || extensions != 3 {
			t.Fatalf("expected all extensions, got %d: %v", extensions, err)
		}
		var hasTrgmIndex bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('messages_plain_text_trgm_idx') IS NOT NULL`).
			Scan(&hasTrgmIndex); err != nil || !hasTrgmIndex {
			t.Fatalf("missing search trigram index: %v, %v", hasTrgmIndex, err)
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

func TestUpgradeIMFromV01(t *testing.T) {
	pool := isolatedPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	initial, err := migrations.Files.ReadFile("0001_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	if err := migrate(ctx, pool, fstest.MapFS{"0001_init.sql": {Data: initial}}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
        INSERT INTO users (username,email,display_name,password_hash,role)
            VALUES ('alice','a@example.invalid','Alice','fixture','owner'), ('bob','b@example.invalid','Bob','fixture','member');
        INSERT INTO friendships (requester_id,addressee_id,status)
            SELECT a.id,b.id,'accepted' FROM users a,users b WHERE a.username='alice' AND b.username='bob';
        INSERT INTO conversations (kind,created_by,last_seq) SELECT 'group',requester_id,1 FROM friendships;
        INSERT INTO conversation_members (conversation_id,actor_kind,actor_id)
            SELECT id,'human',created_by FROM conversations;
        INSERT INTO messages (conversation_id,seq,sender_kind,sender_id,blocks,plain_text)
            SELECT id,1,'human',created_by,'[{"type":"markdown","id":"m","text":"hello"}]','hello' FROM conversations`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	// Replay the DDL itself as well as exercising the runner's ledger check.
	upgrade, err := migrations.Files.ReadFile("0002_im_v02.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, string(upgrade)); err != nil {
		t.Fatalf("replay v0.2 migration: %v", err)
	}
	var preserved bool
	err = pool.QueryRow(ctx, `SELECT u.bio='' AND u.chat_no='100001' AND f.requester_remark='' AND f.addressee_remark=''
        AND c.announcement='' AND c.disbanded_at IS NULL AND c.group_no ~ '^[1-9][0-9]{5,11}$'
        AND NOT cm.is_pinned AND cm.pinned_at IS NULL
        AND NOT cm.is_muted AND cm.hidden_before_seq=0 AND m.edited_at IS NULL AND m.recalled_at IS NULL
        AND m.plain_text='hello' AND m.seq=c.last_seq AND f.status='accepted'
        FROM users u JOIN friendships f ON f.requester_id=u.id
        JOIN conversations c ON c.created_by=u.id
        JOIN conversation_members cm ON cm.conversation_id=c.id AND cm.actor_id=u.id
        JOIN messages m ON m.conversation_id=c.id AND m.sender_id=u.id`).Scan(&preserved)
	if err != nil || !preserved {
		t.Fatalf("unexpected v0.1 data or v0.2 defaults: preserved=%v, err=%v", preserved, err)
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
	broken := fstest.MapFS{"0004_failure.sql": {Data: []byte("CREATE TABLE rollback_probe (id INT); SELECT 1/0;")}}
	err := migrate(ctx, pool, broken)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "22012" {
		t.Fatalf("expected a division by zero, got %v", err)
	}
	var entries int
	var rolledBack bool
	if err := pool.QueryRow(ctx, `SELECT count(*), to_regclass('rollback_probe') IS NULL FROM schema_migrations`).
		Scan(&entries, &rolledBack); err != nil || entries != 3 || !rolledBack {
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
	exec(`UPDATE users SET bio=repeat('字',280) WHERE id=$1`, a)
	reject("23514", `UPDATE users SET bio=repeat('字',281) WHERE id=$1`, a)
	exec(`UPDATE users SET chat_no='100001' WHERE id=$1`, a)
	reject("23505", `UPDATE users SET chat_no='100001' WHERE id=$1`, b)
	reject("23514", `UPDATE users SET chat_no='012345' WHERE id=$1`, b)
	reject("23514", `UPDATE users SET chat_no='1234' WHERE id=$1`, b)
	reject("23514", `UPDATE system_settings SET value = '{"mode":"invalid"}' WHERE key = 'registration_mode'`)
	const addFriend = `INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'pending')`
	exec(addFriend, a, b)
	reject("23505", addFriend, b, a)
	reject("23514", addFriend, a, a)
	reject("23514", `UPDATE friendships SET requester_remark=repeat('x',65) WHERE requester_id=$1`, a)
	reject("23514", `UPDATE friendships SET addressee_remark=repeat('x',65) WHERE addressee_id=$1`, b)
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
	reject("23514", `UPDATE conversations SET group_no='10000001' WHERE id=$1`, c)
	reject("23514", `UPDATE conversations SET group_no='01234567' WHERE id=$1`, other)
	reject("23514", `UPDATE conversations SET group_no=NULL WHERE id=$1`, other)
	exec(`UPDATE conversations SET group_no='10000001' WHERE id=$1`, other)
	reject("23514", `UPDATE conversations SET announcement=repeat('x',1001) WHERE id=$1`, other)
	reject("23514", `INSERT INTO conversation_members (conversation_id,actor_kind,actor_id,hidden_before_seq)
        VALUES ($1,'human',$2,-1)`, c, a)
	const add = `INSERT INTO messages (id, conversation_id, seq, sender_kind, sender_id, client_msg_id, blocks)
        VALUES ($1, $2, $3, 'human', $4, $5, '[]')`
	exec(add, m, c, 1, a, "client-1")
	reject("23505", add, uuid.New(), c, 1, b, "client-2")
	reject("23505", add, uuid.New(), c, 2, a, "client-1")
	second := uuid.New()
	exec(add, second, c, 2, b, "client-1")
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

	const react = `INSERT INTO message_reactions (message_id,user_id,emoji) VALUES ($1,$2,$3)`
	exec(react, m, a, "👍")
	reject("23505", react, m, a, "👍")
	exec(react, m, b, "👍")
	exec(react, m, a, "🎉")
	exec(react, second, a, "👍")
	reject("23514", react, m, a, "")
	reject("23514", react, m, a, strings.Repeat("👍", 17))
	reactor := uuid.New()
	exec(addUser, reactor, "reactor", "reactor@example.invalid")
	exec(react, m, reactor, "👍")
	exec(`DELETE FROM users WHERE id=$1`, reactor)
	exec(`DELETE FROM messages WHERE id=$1`, second)
	var remaining int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM message_reactions`).Scan(&remaining); err != nil || remaining != 3 {
		t.Fatalf("reaction cascades: remaining=%d, err=%v", remaining, err)
	}

	const attach = `INSERT INTO attachments (uploader_id,conversation_id,kind,filename,mime_type,size_bytes,sha256,storage_key)
        VALUES ($1,$2,$3,'photo.png','image/png',$4,$5,$6)`
	hash := strings.Repeat("ab09", 16)
	reject("23514", attach, a, c, "video", 1, hash, "invalid")
	reject("23514", attach, a, c, "image", 0, hash, "invalid")
	reject("23514", attach, a, c, "image", 1, hash[:63], "invalid")
	reject("23514", attach, a, c, "image", 1, strings.ToUpper(hash), "invalid")
	exec(attach, a, c, "image", 1, hash, "photo")
	exec(attach, b, nil, "avatar", 1, hash, "avatar")
	exec(attach, a, c, "file", 1, hash, "file")
	reject("23505", attach, b, nil, "file", 1, hash, "photo")
	reject("23514", `UPDATE attachments SET width=0 WHERE storage_key='photo'`)
	reject("23514", `UPDATE attachments SET height=-1 WHERE storage_key='photo'`)
	reject("23514", `UPDATE attachments SET filename='' WHERE storage_key='photo'`)
	reject("23514", `UPDATE attachments SET mime_type=repeat('x',129) WHERE storage_key='photo'`)

	exec(`DELETE FROM conversations WHERE id=$1`, c)
	var empty bool
	if err := pool.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM messages)
        AND NOT EXISTS (SELECT FROM message_reactions)
        AND NOT EXISTS (SELECT FROM agent_approvals)`).Scan(&empty); err != nil || !empty {
		t.Fatalf("missing cascade: empty=%v, err=%v", empty, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM attachments WHERE conversation_id IS NULL`).
		Scan(&remaining); err != nil || remaining != 3 {
		t.Fatalf("expected all attachments retained and detached, got %d: %v", remaining, err)
	}
}
