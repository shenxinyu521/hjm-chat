package store

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestIsReservedVanityNo(t *testing.T) {
	for _, no := range []string{"", "10000", "99999", "100000", "100001", "100100", "666666", "888888", "99999999",
		"29111147", "39888852", "296000", "951666", "715888", "123456", "654321", "712346", "8298761",
		"121212", "520520", "13141314", "123321", "12344321", "118899", "41188992", "726688", "378899",
		"837520", "761314"} {
		if !IsReservedVanityNo(no) {
			t.Errorf("expected reserved %q", no)
		}
	}
	for _, no := range []string{"100101", "482917", "39507241", "744412", "28673459"} {
		if IsReservedVanityNo(no) {
			t.Errorf("expected ordinary %q", no)
		}
	}
}

// Force real 23505 errors on every draw of a small pool. This tests the
// savepoint rollback and tier boundaries without relying on a lucky draw.
func TestAllocateNumberSavepointsAndConstraintNames(t *testing.T) {
	pool := storetest.Pool(t)
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `INSERT INTO users (chat_no,username,email,display_name,password_hash)
        VALUES ('100001','founder','founder@example.invalid','first','hash'),
            ('482917','sample','sample@example.invalid','6','hash'),
            ('4829173','sample7','other@example.invalid','7','hash')`); err != nil {
		t.Fatal(err)
	}
	tiny := []numberPool{{482917, 482917}, {4829173, 4829173}, {39507241, 39507241}}
	var attempts int
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		return allocateNumber(ctx, tx, "users_chat_no_uidx", tiny, true, func(sp pgx.Tx, no string) error {
			attempts++
			_, err := sp.Exec(ctx, `INSERT INTO users(chat_no,username,email,display_name,password_hash)
                VALUES ($1,'winner','winner@example.invalid','winner','hash')`, no)
			return err
		})
	})
	if err != nil || attempts != 1+32+32+1 {
		t.Fatalf("attempts=%d, error=%v", attempts, err)
	}
	var no string
	if err := pool.QueryRow(ctx, "SELECT chat_no FROM users WHERE username='winner'").Scan(&no); err != nil || no != "39507241" {
		t.Fatalf("winner=%q: %v", no, err)
	}
	for _, duplicate := range []string{"username", "email"} {
		attempts = 0
		_, err := transact(ctx, New(pool), "collision test", func(tx pgx.Tx) (struct{}, error) {
			return struct{}{}, allocateNumber(ctx, tx, "users_chat_no_uidx", []numberPool{{492718, 492718}}, false, func(sp pgx.Tx, no string) error {
				attempts++
				name, email := "new_username", "new@example.invalid"
				if duplicate == "username" {
					name = "founder"
				} else {
					email = "founder@example.invalid"
				}
				_, err := sp.Exec(ctx, `INSERT INTO users(chat_no,username,email,display_name,password_hash)
                    VALUES ($1,$2,$3,'unused','hash')`, no, name, email)
				return err
			})
		})
		if !errors.Is(err, ErrConflict) || attempts != 1 {
			t.Fatalf("%s conflict retried %d times: %v", duplicate, attempts, err)
		}
	}
	owner := storetest.User(t, pool, "owner")
	if _, err := pool.Exec(ctx, `INSERT INTO conversations(kind,group_no,created_by) VALUES ('group','39507241',$1)`, owner); err != nil {
		t.Fatal(err)
	}
	attempts = 0
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		return allocateNumber(ctx, tx, "conversations_group_no_uidx", groupPools, false, func(sp pgx.Tx, no string) error {
			attempts++
			if attempts == 1 {
				no = "39507241"
			} else {
				no = "48291735"
			}
			_, err := sp.Exec(ctx, `INSERT INTO conversations(kind,group_no,created_by) VALUES ('group',$1,$2)`, no, owner)
			return err
		})
	})
	if err != nil || attempts != 2 {
		t.Fatalf("group attempts=%d: %v", attempts, err)
	}
}
