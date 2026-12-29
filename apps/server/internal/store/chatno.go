package store

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// IsReservedVanityNo identifies numbers excluded from both random pools.
// Administrative assignment intentionally bypasses this filter.
func IsReservedVanityNo(no string) bool {
	n := len(no)
	value, err := strconv.ParseUint(no, 10, 64)
	if err != nil || n < 6 || no[0] == '0' || value <= 100100 {
		return true
	}
	if strings.HasSuffix(no, "520") || strings.HasSuffix(no, "1314") ||
		no[n-1] == no[n-2] && no[n-2] == no[n-3] ||
		no[n-1] == no[n-2] && no[n-3] == no[n-4] {
		return true
	}

	palindrome := true
	for i := 0; i < n; i++ {
		if no[i] != no[n-1-i] {
			palindrome = false
		}
		if i >= 3 {
			step := int(no[i]) - int(no[i-1])
			if step >= -1 && step <= 1 && int(no[i-1])-int(no[i-2]) == step && int(no[i-2])-int(no[i-3]) == step {
				return true // Four identical digits, or a run ascending/descending by one.
			}
		}
		if i >= 5 && no[i] == no[i-1] && no[i-2] == no[i-3] && no[i-4] == no[i-5] {
			return true
		}
	}
	// Include four-digit cycles such as 13141314.
	for period := 2; period <= 4 && 2*period <= n; period++ {
		if n%period == 0 && no[period:] == no[:n-period] {
			return true
		}
	}
	return palindrome
}

type numberPool struct{ low, high int64 }

var (
	chatPools             = []numberPool{{100101, 999999}, {1000000, 9999999}, {10000000, 99999999}}
	groupPools            = []numberPool{{10000000, 99999999}}
	errGeneratedNameTaken = errors.New("generated username already in use")
)

func (p numberPool) draw(ctx context.Context) (string, error) {
	size := big.NewInt(p.high - p.low + 1)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		offset, err := rand.Int(rand.Reader, size)
		if err != nil {
			return "", fmt.Errorf("draw random number: %w", err)
		}
		no := strconv.FormatInt(p.low+offset.Int64(), 10)
		if !IsReservedVanityNo(no) {
			return no, nil
		}
	}
}

// A pgx transaction nested inside tx uses SAVEPOINT. Inspect the raw PostgreSQL
// error here before dbError translates other unique violations to conflicts.
func allocateNumber(ctx context.Context, tx pgx.Tx, index string, pools []numberPool, first bool, insert func(pgx.Tx, string) error) error {
	for _, pool := range pools {
		for draws := 0; draws < 32; {
			no := "100001"
			if first {
				first = false
			} else {
				draws++
				var err error
				no, err = pool.draw(ctx)
				if err != nil {
					return err
				}
			}
			err := pgx.BeginFunc(ctx, tx, func(sp pgx.Tx) error { return insert(sp, no) })
			var pgErr *pgconn.PgError
			if errors.Is(err, errGeneratedNameTaken) || (errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == index) {
				continue
			}
			return err
		}
	}
	return fmt.Errorf("number pool exhausted: %w", ErrConflict)
}
