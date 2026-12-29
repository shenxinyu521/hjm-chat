// Package storetest supplies isolated PostgreSQL fixtures for server tests.
package storetest

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/db"
)

func Pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn, err := config.TestDatabaseURL()
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal("bad test URL")
	}
	schema := "hjm_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	params := u.Query()
	params.Set("hjm.test_schema", schema)
	params.Set("search_path", schema+",public")
	params.Set("pool_max_conns", "12")
	u.RawQuery = params.Encode()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	pool, err := db.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	var database string
	if err := pool.QueryRow(ctx, "SELECT current_database()").Scan(&database); err != nil {
		t.Fatal(err)
	}
	if database != strings.TrimPrefix(u.Path, "/") || !strings.HasSuffix(database, "_test") {
		t.Fatal("refusing non-test database")
	}
	if _, err := pool.Exec(ctx, `DO $$ BEGIN
        EXECUTE format('CREATE SCHEMA %I',current_setting('hjm.test_schema'));
    END $$`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		if _, err := pool.Exec(cleanup, `DO $$ BEGIN
            IF current_schema() IS DISTINCT FROM current_setting('hjm.test_schema')
                OR current_setting('hjm.test_schema') !~ '^hjm_test_[0-9a-f]{32}$'
            THEN RAISE EXCEPTION 'unexpected test schema'; END IF;
            EXECUTE format('DROP SCHEMA %I CASCADE',current_setting('hjm.test_schema'));
        END $$`); err != nil {
			t.Errorf("drop test schema: %v", err)
		}
	})
	var active string
	if err := pool.QueryRow(ctx, "SELECT current_schema()").Scan(&active); err != nil || active != schema {
		t.Fatalf("refusing unexpected schema %q: %v", active, err)
	}
	t.Logf("PostgreSQL %s, isolated schema %s", database, active)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	return pool
}

func User(t *testing.T, pool *pgxpool.Pool, name string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := pool.QueryRow(t.Context(), `INSERT INTO users (username,email,display_name,password_hash)
        VALUES ($1,$2,$3,'test_fixture') RETURNING id`, name, name+"@example.invalid", name).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func Agent(t *testing.T, pool *pgxpool.Pool, owner uuid.UUID) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := pool.QueryRow(t.Context(), `INSERT INTO agents (owner_user_id,handle,display_name,token_prefix,token_hash)
        VALUES ($1,'test-agent','Test Agent','fixture',repeat('b',64)) RETURNING id`, owner).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}
