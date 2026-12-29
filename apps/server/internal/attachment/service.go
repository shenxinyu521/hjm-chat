// Package attachment stores private uploads and serves signed or authenticated
// downloads. Mount NewHTTPHandler(NewService(pool, cfg)).MountRoutes on chi.
package attachment

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"io/fs"
	"log/slog"
	"math"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

const (
	attachmentPath = "/api/v1/attachments"
	avatarLimit    = 5 << 20
	imageLimit     = 15 << 20
	defaultURLTTL  = 24 * time.Hour
)

var (
	errInvalid          = errors.New("invalid attachment request")
	errInvalidMedia     = errors.New("invalid image data")
	errUnsupportedMedia = errors.New("unsupported image type")
	errUnauthorized     = errors.New("authentication required")
	errForbidden        = errors.New("attachment access denied")
	errNotFound         = errors.New("attachment not found")
)

type Service struct {
	db             store
	objects        ObjectStore
	maxUploadBytes int64
	signingSecret  []byte
}

// NewService uses the private upload directory and secret validated by config.Load.
func NewService(pool *pgxpool.Pool, cfg config.Config) *Service {
	return NewServiceWithStore(pool, cfg, NewLocalFSStore(cfg.UploadDir))
}

func NewServiceWithStore(pool *pgxpool.Pool, cfg config.Config, objects ObjectStore) *Service {
	return &Service{
		db: store{pool}, objects: objects, maxUploadBytes: cfg.MaxUploadBytes,
		signingSecret: []byte(cfg.JWTSecret),
	}
}

func (s *Service) signature(id uuid.UUID, exp int64) []byte {
	mac := hmac.New(sha256.New, s.signingSecret)
	mac.Write([]byte(id.String() + ":" + strconv.FormatInt(exp, 10)))
	return mac.Sum(nil)
}

// SignURL uses a 24-hour lifetime when ttl is zero.
func (s *Service) SignURL(id uuid.UUID, ttl time.Duration) string {
	if ttl == 0 {
		ttl = defaultURLTTL
	}
	exp := time.Now().Add(ttl).Unix()
	return fmt.Sprintf("%s/%s?exp=%d&sig=%x", attachmentPath, id, exp, s.signature(id, exp))
}

func (s *Service) VerifySignature(id uuid.UUID, exp int64, sig string, now time.Time) bool {
	if len(s.signingSecret) == 0 || now.Unix() > exp || len(sig) != 2*sha256.Size {
		return false
	}
	got, err := hex.DecodeString(sig)
	return err == nil && hmac.Equal(got, s.signature(id, exp))
}

func cleanFilename(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, `\`, "/"))
	var clean strings.Builder
	count := 0
	for _, r := range name {
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) || r == '"' || r == '\'' {
			continue
		}
		if count == 0 && unicode.IsSpace(r) {
			continue
		}
		clean.WriteRune(r)
		count++
		if count == 255 {
			break
		}
	}
	name = strings.TrimSpace(clean.String())
	if name == "" || name == "." || name == ".." || name == "/" {
		return "file"
	}
	return name
}

func safeRaster(mime string) bool {
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	}
	return false
}

// ReadAt leaves the upload positioned at byte zero. DecodeConfig can read
// beyond the sniff window (e.g. a JPEG with a long metadata segment).
func inspect(ctx context.Context, a *protocol.Attachment, file *io.SectionReader) error {
	var head [512]byte
	n, err := file.ReadAt(head[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("sniff attachment: %w", err)
	}
	if n == 0 {
		return errInvalid
	}
	a.MIMEType = http.DetectContentType(head[:n])
	if !safeRaster(a.MIMEType) {
		if a.Kind != protocol.AttachmentKindFile {
			return errUnsupportedMedia
		}
		return nil
	}
	if a.MIMEType == "image/webp" {
		return nil // No WebP decoder in the standard library.
	}
	cfg, format, err := image.DecodeConfig(contextReader{ctx, file})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var diskErr *fs.PathError
	if errors.As(err, &diskErr) {
		return fmt.Errorf("read image metadata: %w", err)
	}
	if err != nil || "image/"+format != a.MIMEType || cfg.Width <= 0 || cfg.Height <= 0 ||
		cfg.Width > math.MaxInt32 || cfg.Height > math.MaxInt32 {
		return errInvalidMedia
	}
	width, height := int64(cfg.Width), int64(cfg.Height)
	a.Width, a.Height = &width, &height
	return nil
}

type uploadInput struct {
	kind           protocol.AttachmentKind
	conversationID *uuid.UUID
	filename       string
	size           int64
	file           io.ReaderAt
}

func (s *Service) upload(ctx context.Context, userID uuid.UUID, in uploadInput) (protocol.Attachment, error) {
	limit := s.maxUploadBytes
	switch in.kind {
	case protocol.AttachmentKindAvatar:
		limit = avatarLimit
	case protocol.AttachmentKindImage:
		limit = imageLimit
	case protocol.AttachmentKindFile:
	default:
		return protocol.Attachment{}, errInvalid
	}
	if in.size <= 0 {
		return protocol.Attachment{}, errInvalid
	}
	if in.size > limit {
		return protocol.Attachment{}, ErrTooLarge
	}
	if in.conversationID != nil {
		if err := s.db.requireMember(ctx, *in.conversationID, userID); err != nil {
			return protocol.Attachment{}, err
		}
	}
	a := record{Attachment: protocol.Attachment{
		ID: uuid.New(), UploaderID: userID, ConversationID: in.conversationID,
		Kind: in.kind, Filename: cleanFilename(in.filename),
	}}
	if err := inspect(ctx, &a.Attachment, io.NewSectionReader(in.file, 0, limit)); err != nil {
		return protocol.Attachment{}, err
	}
	id := a.ID.String()
	a.key = id[:2] + "/" + id
	var err error
	a.SizeBytes, a.digest, err = s.objects.Put(ctx, a.key, io.NewSectionReader(in.file, 0, limit+1), limit)
	if err != nil {
		return protocol.Attachment{}, fmt.Errorf("store attachment: %w", err)
	}
	if a.SizeBytes != in.size {
		err = fmt.Errorf("stored attachment %s size mismatch", a.ID)
	} else {
		err = s.db.insert(ctx, &a)
	}
	if err != nil {
		// A disconnected client must not cancel compensation for a failed insert.
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if deleteErr := s.objects.Delete(cleanup, a.key); deleteErr != nil {
			slog.ErrorContext(cleanup, "remove unpublished attachment", "id", a.ID, "error", deleteErr)
			return protocol.Attachment{}, errors.Join(err, fmt.Errorf("clean up attachment %s: %w", a.ID, deleteErr))
		}
		return protocol.Attachment{}, err
	}
	a.URL = s.SignURL(a.ID, 0)
	return a.Attachment, nil
}

func (s *Service) download(ctx context.Context, id, userID uuid.UUID, signed bool) (record, io.ReadCloser, error) {
	if !signed && userID == uuid.Nil {
		return record{}, nil, errUnauthorized
	}
	a, err := s.db.lookup(ctx, id)
	if err != nil {
		return record{}, nil, err
	}
	if !signed && a.Kind != protocol.AttachmentKindAvatar && a.UploaderID != userID {
		if a.ConversationID == nil {
			return record{}, nil, errForbidden
		}
		if err := s.db.requireMember(ctx, *a.ConversationID, userID); err != nil {
			return record{}, nil, err
		}
	}
	file, size, err := s.objects.Open(ctx, a.key)
	if errors.Is(err, fs.ErrNotExist) {
		return record{}, nil, errNotFound
	}
	if err != nil {
		return record{}, nil, fmt.Errorf("open attachment: %w", err)
	}
	if size != a.SizeBytes {
		return record{}, nil, errors.Join(fmt.Errorf("attachment %s size mismatch", id), file.Close())
	}
	return a, file, nil
}
