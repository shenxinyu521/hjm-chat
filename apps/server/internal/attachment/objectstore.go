package attachment

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"regexp"

	"github.com/google/uuid"
)

// ObjectStore publishes a complete object only on successful Put. The digest
// is the lowercase SHA-256 of the bytes actually stored.
type ObjectStore interface {
	Put(ctx context.Context, key string, r io.Reader, maxBytes int64) (written int64, sha256Hex string, err error)
	Open(ctx context.Context, key string) (io.ReadCloser, int64, error)
	Delete(ctx context.Context, key string) error
}

var (
	ErrTooLarge  = errors.New("attachment exceeds size limit")
	errUnsafeKey = errors.New("unsafe attachment storage key or path")
	objectKey    = regexp.MustCompile(`^[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?$`)
)

// LocalFSStore uses a private directory and a two-digit shard per object.
// The configured parent path is trusted. No client filename enters the path.
type LocalFSStore struct{ dir string }

func NewLocalFSStore(dir string) *LocalFSStore {
	if dir != "" {
		dir = filepath.Clean(dir)
	}
	return &LocalFSStore{dir: dir}
}

func closeResource(ctx context.Context, c io.Closer) {
	if err := c.Close(); err != nil {
		slog.WarnContext(ctx, "close attachment resource", "error", err)
	}
}

// Pin the shard during each operation. A pathname check alone would leave a
// window for a symlink swap between creating the temporary file and renaming it.
func (s *LocalFSStore) shard(ctx context.Context, key string, create bool) (*os.Root, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !objectKey.MatchString(key) {
		return nil, errUnsafeKey
	}
	if create {
		if err := os.MkdirAll(s.dir, 0o700); err != nil {
			return nil, fmt.Errorf("create upload directory: %w", err)
		}
	}
	info, err := os.Lstat(s.dir)
	if err != nil {
		return nil, fmt.Errorf("inspect upload directory: %w", err)
	}
	if !info.IsDir() {
		return nil, errUnsafeKey
	}
	root, err := os.OpenRoot(s.dir)
	if err != nil {
		return nil, fmt.Errorf("open upload directory: %w", err)
	}
	defer closeResource(ctx, root)
	actual, err := root.Stat(".")
	if err != nil {
		return nil, fmt.Errorf("stat upload directory: %w", err)
	}
	if !os.SameFile(info, actual) {
		return nil, errUnsafeKey
	}
	// Never chmod an existing operator-supplied parent. Only the service
	// may replace its private shards.
	if actual.Mode().Perm()&0o022 != 0 {
		return nil, fmt.Errorf("upload directory is writable by group or others")
	}
	dir := key[:2]
	if create {
		if err := root.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("create object shard: %w", err)
		}
	}
	info, err = root.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("inspect object shard: %w", err)
	}
	if !info.IsDir() {
		return nil, errUnsafeKey
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("object shard must be private (0700)")
	}
	shard, err := root.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("open object shard: %w", err)
	}
	info, err = shard.Lstat(filepath.Base(key))
	if err != nil && !(create && errors.Is(err, os.ErrNotExist)) {
		return nil, fmt.Errorf("inspect object: %w", errors.Join(err, shard.Close()))
	}
	if info != nil && !info.Mode().IsRegular() {
		return nil, errors.Join(errUnsafeKey, shard.Close())
	}
	return shard, nil
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func (s *LocalFSStore) Put(ctx context.Context, key string, r io.Reader, maxBytes int64) (written int64, sha256Hex string, err error) {
	if maxBytes < 0 || maxBytes == math.MaxInt64 {
		return 0, "", fmt.Errorf("invalid object size limit")
	}
	dir, err := s.shard(ctx, key, true)
	if err != nil {
		return 0, "", err
	}
	defer closeResource(ctx, dir)
	tmp := ".upload-" + uuid.NewString()
	f, err := dir.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return 0, "", fmt.Errorf("create temporary object: %w", err)
	}
	defer func() {
		if err != nil {
			if removeErr := dir.Remove(tmp); removeErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary object: %w", removeErr))
			}
		}
	}()

	hash := sha256.New()
	written, err = io.Copy(io.MultiWriter(f, hash), io.LimitReader(contextReader{ctx, r}, maxBytes+1))
	if written > maxBytes {
		err = errors.Join(ErrTooLarge, err)
	}
	if err == nil && ctx.Err() == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close(), ctx.Err()); err != nil {
		return 0, "", fmt.Errorf("write object: %w", err)
	}
	if err = dir.Rename(tmp, filepath.Base(key)); err != nil {
		return 0, "", fmt.Errorf("publish object: %w", err)
	}
	return written, hex.EncodeToString(hash.Sum(nil)), nil
}

func (s *LocalFSStore) Open(ctx context.Context, key string) (io.ReadCloser, int64, error) {
	dir, err := s.shard(ctx, key, false)
	if err != nil {
		return nil, 0, err
	}
	defer closeResource(ctx, dir)
	f, err := dir.Open(filepath.Base(key))
	if err != nil {
		return nil, 0, fmt.Errorf("open object: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		return nil, 0, fmt.Errorf("stat object: %w", errors.Join(err, f.Close()))
	}
	if !info.Mode().IsRegular() {
		return nil, 0, errors.Join(errUnsafeKey, f.Close())
	}
	return struct {
		io.Reader
		io.Closer
	}{contextReader{ctx, f}, f}, info.Size(), nil
}

func (s *LocalFSStore) Delete(ctx context.Context, key string) error {
	dir, err := s.shard(ctx, key, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer closeResource(ctx, dir)
	if err := dir.Remove(filepath.Base(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove object: %w", err)
	}
	return nil
}
