// Package store owns the PostgreSQL transactions used by the IM services.
package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct {
	pool *pgxpool.Pool
}

func New(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

var (
	ErrNotFound      = errors.New("not found")
	ErrConflict      = errors.New("conflict")
	ErrForbidden     = errors.New("forbidden")
	ErrInvalid       = errors.New("invalid input")
	ErrInvite        = errors.New("invalid or exhausted invite")
	ErrSession       = errors.New("invalid session")
	ErrSuspended     = errors.New("account suspended")
	ErrBlocked       = fmt.Errorf("direct messages blocked: %w", ErrForbidden)
	ErrDisbanded     = fmt.Errorf("conversation disbanded: %w", ErrConflict)
	ErrRecallExpired = fmt.Errorf("recall window expired: %w", ErrConflict)
)

// Keep database diagnostics out of the wire error. Only expected constraints
// translate to domain errors; other failures must remain server failures.
func dbError(op string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%s: %w", op, ErrNotFound)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%s: %w", op, ErrConflict)
		case "23503", "23514", "22021", "22P05":
			return fmt.Errorf("%s: %w", op, ErrInvalid)
		}
	}
	return fmt.Errorf("%s: %w", op, err)
}

type queryer interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

func one[T any](ctx context.Context, q queryer, sql string, args ...any) (T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		var zero T
		return zero, dbError("query record", err)
	}
	v, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByNameLax[T])
	return v, dbError("read record", err)
}

func list[T any](ctx context.Context, q queryer, sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, dbError("query records", err)
	}
	result, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[T])
	return result, dbError("read records", err)
}

func transact[T any](ctx context.Context, s *Store, op string, fn func(pgx.Tx) (T, error)) (T, error) {
	var out T
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		var err error
		out, err = fn(tx)
		return err
	})
	if err != nil {
		var zero T
		return zero, dbError(op, err)
	}
	return out, nil
}
