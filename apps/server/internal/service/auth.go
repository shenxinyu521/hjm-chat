package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"golang.org/x/crypto/argon2"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

const (
	accessTTL = 15 * time.Minute
	saltSize  = 16
	keySize   = 32
	memoryKiB = 64 * 1024
	passes    = 3
	threads   = 4
)

var (
	usernamePattern = regexp.MustCompile(`^[a-zA-Z0-9_]{3,32}$`)
	numericUsername = regexp.MustCompile(`^[0-9]+$`)
	// Match the frozen RegisterRequest and User z.email() profile. A mailbox
	// accepted by net/mail (e.g. me@local) may be unreadable by the client.
	emailPattern = regexp.MustCompile(`^([A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$`)
	phcPrefix    = fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$", argon2.Version, memoryKiB, passes, threads)
	// Bound simultaneous 64 MiB Argon2 allocations, including unknown logins.
	hashSlots = make(chan struct{}, 4)
)

type AuthService struct {
	store      *store.Store
	secret     []byte
	refreshTTL time.Duration
	bootstrap  string
	disconnect func(uuid.UUID, ...uuid.UUID)
}

type accessClaims struct {
	jwt.RegisteredClaims
	Role protocol.Role `json:"role"`
	SID  *string       `json:"sid,omitempty"`
}

// ID is the JWT jti. Older tokens also used it as the refresh session ID.
type Session struct {
	User      protocol.User
	ID        uuid.UUID
	SessionID uuid.UUID
	ExpiresAt time.Time
}

func passwordKey(ctx context.Context, password string, salt []byte) ([]byte, error) {
	select {
	case hashSlots <- struct{}{}:
		defer func() { <-hashSlots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return argon2.IDKey([]byte(password), salt, passes, memoryKiB, threads, keySize), nil
}

func hashPassword(ctx context.Context, password string) (string, error) {
	salt := make([]byte, saltSize)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("generate salt: %w", err)
	}
	key, err := passwordKey(ctx, password, salt)
	if err != nil {
		return "", err
	}
	return phcPrefix + base64.RawStdEncoding.EncodeToString(salt) + "$" + base64.RawStdEncoding.EncodeToString(key), nil
}

func verifyPassword(ctx context.Context, encoded, password string) (bool, error) {
	// Only accept the bounded PHC profile we generate. Avoid allocating
	// attacker-controlled amounts of memory from a damaged hash record.
	rest, ok := strings.CutPrefix(encoded, phcPrefix)
	if !ok {
		return false, nil
	}
	saltText, keyText, ok := strings.Cut(rest, "$")
	if !ok {
		return false, nil
	}
	salt, err := base64.RawStdEncoding.Strict().DecodeString(saltText)
	if err != nil || len(salt) != saltSize {
		return false, nil
	}
	want, err := base64.RawStdEncoding.Strict().DecodeString(keyText)
	if err != nil || len(want) != keySize {
		return false, nil
	}
	got, err := passwordKey(ctx, password, salt)
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(want, got) == 1, nil
}

func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (a *AuthService) newSession(device *string) (store.NewSession, string, error) {
	var next store.NewSession
	if len(a.secret) < 32 || a.refreshTTL <= 0 {
		return next, "", errors.New("invalid authentication configuration")
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return next, "", fmt.Errorf("generate refresh token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw[:])
	next = store.NewSession{ID: uuid.New(), TokenHash: tokenHash(token), ExpiresAt: time.Now().UTC().Add(a.refreshTTL)}
	if device != nil {
		next.DeviceName = *device
	}
	return next, token, nil
}

func (a *AuthService) sign(user protocol.User, session store.NewSession, refresh string) (protocol.AuthResponse, error) {
	now := time.Now().UTC().Truncate(time.Second)
	exp := now.Add(accessTTL)
	claims := accessClaims{RegisteredClaims: jwt.RegisteredClaims{
		Subject: user.ID.String(), ID: session.ID.String(), IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(exp),
	}, Role: user.Role, SID: new(session.ID.String())}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(a.secret)
	if err != nil {
		return protocol.AuthResponse{}, fmt.Errorf("sign access token: %w", err)
	}
	return protocol.AuthResponse{User: user, AccessToken: token, RefreshToken: refresh, ExpiresAt: exp}, nil
}

func (a *AuthService) Register(ctx context.Context, in protocol.RegisterRequest) (protocol.AuthResponse, error) {
	var empty protocol.AuthResponse
	username := ""
	if in.Username != nil {
		username = *in.Username
		if !usernamePattern.MatchString(username) || numericUsername.MatchString(username) {
			return empty, ErrInvalid
		}
	}
	if !emailPattern.MatchString(in.Email) ||
		strings.TrimSpace(in.DisplayName) == "" || in.Password == "" || in.InviteCode != nil && *in.InviteCode == "" {
		return empty, ErrInvalid
	}
	next, token, err := a.newSession(in.DeviceName)
	if err != nil {
		return empty, err
	}
	hash, err := hashPassword(ctx, in.Password)
	if err != nil {
		return empty, err
	}
	user, err := a.store.Register(ctx, store.Registration{
		Username: username, Email: in.Email, DisplayName: in.DisplayName, PasswordHash: hash, InviteCode: in.InviteCode,
		BootstrapAdminEmail: a.bootstrap,
	}, next)
	if err != nil {
		return empty, err
	}
	return a.sign(user, next, token)
}

func (a *AuthService) Login(ctx context.Context, in protocol.LoginRequest) (protocol.AuthResponse, error) {
	var empty protocol.AuthResponse
	if strings.TrimSpace(in.Identifier) == "" || in.Password == "" {
		return empty, ErrInvalid
	}
	id, hash, err := a.store.Credentials(ctx, strings.TrimSpace(in.Identifier))
	if errors.Is(err, store.ErrNotFound) {
		if _, err := passwordKey(ctx, in.Password, make([]byte, saltSize)); err != nil {
			return empty, err
		}
		return empty, ErrCredentials
	}
	if err != nil {
		return empty, err
	}
	ok, err := verifyPassword(ctx, hash, in.Password)
	if err != nil {
		return empty, err
	}
	if !ok {
		return empty, ErrCredentials
	}
	next, token, err := a.newSession(in.DeviceName)
	if err != nil {
		return empty, err
	}
	user, err := a.store.LoginVerified(ctx, id, next, hash)
	if err != nil {
		return empty, err
	}
	return a.sign(user, next, token)
}

func (a *AuthService) Refresh(ctx context.Context, in protocol.RefreshRequest) (protocol.AuthResponse, error) {
	var empty protocol.AuthResponse
	if in.RefreshToken == "" {
		return empty, ErrInvalid
	}
	next, token, err := a.newSession(nil)
	if err != nil {
		return empty, err
	}
	user, previous, err := a.store.RotateSessionWithID(ctx, tokenHash(in.RefreshToken), next)
	if err != nil {
		return empty, err
	}
	a.endSessions(user.ID, previous)
	return a.sign(user, next, token)
}

func (a *AuthService) endSessions(userID uuid.UUID, ids ...uuid.UUID) {
	if a.disconnect != nil && len(ids) > 0 {
		a.disconnect(userID, ids...)
	}
}

func (a *AuthService) Logout(ctx context.Context, in protocol.LogoutRequest) error {
	if in.RefreshToken == "" {
		return ErrInvalid
	}
	userID, id, err := a.store.RevokeRefreshToken(ctx, tokenHash(in.RefreshToken))
	if err == nil && id != uuid.Nil {
		a.endSessions(userID, id)
	}
	return err
}

func (a *AuthService) Authenticate(ctx context.Context, raw string) (Session, error) {
	if len(a.secret) < 32 || raw == "" {
		return Session{}, ErrUnauthorized
	}
	var claims accessClaims
	token, err := jwt.ParseWithClaims(raw, &claims, func(_ *jwt.Token) (any, error) { return a.secret, nil },
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}), jwt.WithExpirationRequired(), jwt.WithIssuedAt())
	if err != nil || !token.Valid || claims.IssuedAt == nil || claims.ExpiresAt == nil ||
		claims.ExpiresAt.Sub(claims.IssuedAt.Time) != accessTTL || claims.Role == "" {
		return Session{}, ErrUnauthorized
	}
	userID, err := uuid.Parse(claims.Subject)
	if err != nil {
		return Session{}, ErrUnauthorized
	}
	tokenID, err := uuid.Parse(claims.ID)
	if err != nil || tokenID == uuid.Nil {
		return Session{}, ErrUnauthorized
	}
	sessionID := tokenID
	if claims.SID != nil {
		sessionID, err = uuid.Parse(*claims.SID)
		if err != nil || sessionID == uuid.Nil {
			return Session{}, ErrUnauthorized
		}
	}
	user, err := a.store.SessionUser(ctx, userID, sessionID)
	if err != nil {
		return Session{}, err
	}
	return Session{User: user, ID: tokenID, SessionID: sessionID, ExpiresAt: claims.ExpiresAt.Time}, nil
}

func (a *AuthService) CheckSession(ctx context.Context, session Session) error {
	if !time.Now().Before(session.ExpiresAt) {
		return ErrUnauthorized
	}
	_, err := a.store.SessionUser(ctx, session.User.ID, session.SessionID)
	return err
}

func validAvatar(raw *string) bool {
	if raw == nil || *raw == "" {
		return true
	}
	if strings.IndexFunc(*raw, unicode.IsSpace) >= 0 || strings.Contains(*raw, `\`) {
		return false
	}
	u, err := url.Parse(*raw)
	if err != nil {
		return false
	}
	if u.Scheme == "http" || u.Scheme == "https" {
		return u.Hostname() != "" && u.User == nil
	}
	id, ok := strings.CutPrefix(u.Path, "/api/v1/attachments/")
	if !ok || u.Scheme != "" || u.Host != "" || u.RawPath != "" || len(id) != 36 {
		return false
	}
	attachmentID, err := uuid.Parse(id)
	return err == nil && attachmentID != uuid.Nil
}

func (a *AuthService) UpdateProfile(ctx context.Context, userID uuid.UUID, in protocol.UpdateProfileRequest) (protocol.User, error) {
	if in.DisplayName == nil && in.Bio == nil && in.AvatarURL == nil ||
		in.Bio != nil && utf8.RuneCountInString(*in.Bio) > 280 || !validAvatar(in.AvatarURL) {
		return protocol.User{}, ErrInvalid
	}
	if in.DisplayName != nil {
		name := strings.TrimSpace(*in.DisplayName)
		if name == "" || utf8.RuneCountInString(name) > 64 {
			return protocol.User{}, ErrInvalid
		}
		in.DisplayName = &name
	}
	return a.store.UpdateProfile(ctx, userID, in)
}

func (a *AuthService) ChangePassword(ctx context.Context, userID, currentID uuid.UUID, in protocol.ChangePasswordRequest) error {
	if in.CurrentPassword == "" || utf8.RuneCountInString(in.NewPassword) < 8 || in.CurrentPassword == in.NewPassword {
		return ErrInvalid
	}
	old, err := a.store.PasswordHash(ctx, userID)
	if err != nil {
		return err
	}
	ok, err := verifyPassword(ctx, old, in.CurrentPassword)
	if err != nil {
		return err
	}
	if !ok {
		return ErrCredentials
	}
	next, err := hashPassword(ctx, in.NewPassword)
	if err != nil {
		return err
	}
	ids, err := a.store.ChangePassword(ctx, userID, currentID, old, next)
	if err == nil {
		a.endSessions(userID, ids...)
	}
	return err
}

func (a *AuthService) ListSessions(ctx context.Context, userID, currentID uuid.UUID) ([]protocol.SessionInfo, error) {
	return a.store.ListSessions(ctx, userID, currentID)
}

func (a *AuthService) RevokeSession(ctx context.Context, userID, id uuid.UUID) error {
	err := a.store.RevokeSession(ctx, userID, id)
	if err == nil {
		a.endSessions(userID, id)
	}
	return err
}
