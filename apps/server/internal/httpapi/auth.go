package httpapi

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

type sessionKey struct{}

func userFromContext(ctx context.Context) (protocol.User, bool) {
	session, ok := ctx.Value(sessionKey{}).(service.Session)
	return session.User, ok && session.User.ID != uuid.Nil
}

func SessionIDFromContext(ctx context.Context) (uuid.UUID, bool) {
	session, ok := ctx.Value(sessionKey{}).(service.Session)
	return session.SessionID, ok && session.SessionID != uuid.Nil
}

func UserIDFromContext(ctx context.Context) (uuid.UUID, bool) {
	u, ok := userFromContext(ctx)
	return u.ID, ok
}

func RoleFromContext(ctx context.Context) (protocol.Role, bool) {
	u, ok := userFromContext(ctx)
	return u.Role, ok
}

func bearerSession(auth *service.AuthService, r *http.Request) (service.Session, error) {
	headers := r.Header.Values("Authorization")
	if len(headers) != 1 {
		return service.Session{}, service.ErrUnauthorized
	}
	parts := strings.Fields(headers[0])
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return service.Session{}, service.ErrUnauthorized
	}
	return auth.Authenticate(r.Context(), parts[1])
}

// TryAuthFunc leaves the response untouched so the download handler can also
// accept a signed URL when a Bearer credential is absent or invalid.
func TryAuthFunc(auth *service.AuthService) func(*http.Request) (uuid.UUID, bool) {
	return func(r *http.Request) (uuid.UUID, bool) {
		session, err := bearerSession(auth, r)
		if err != nil {
			return uuid.Nil, false
		}
		return session.User.ID, true
	}
}

// AuthMiddleware validates a supplied Bearer credential against the live
// session. RequireAuth enforces its presence on protected routes.
func AuthMiddleware(auth *service.AuthService) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if len(r.Header.Values("Authorization")) == 0 {
				next.ServeHTTP(w, r)
				return
			}
			session, err := bearerSession(auth, r)
			if err != nil {
				writeError(w, r, err)
				return
			}
			ctx := context.WithValue(r.Context(), sessionKey{}, session)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

func RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := UserIDFromContext(r.Context()); !ok {
			writeError(w, r, service.ErrUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func RequireRole(roles ...protocol.Role) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			role, ok := RoleFromContext(r.Context())
			if !ok {
				writeError(w, r, service.ErrUnauthorized)
				return
			}
			if !slices.Contains(roles, role) {
				writeError(w, r, service.ErrForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func mountAuth(r chi.Router, auth *service.AuthService) {
	r.Post("/api/v1/auth/register", body(http.StatusCreated, func(r request, in protocol.RegisterRequest) (any, error) {
		return auth.Register(r.Context(), in)
	}))
	r.Post("/api/v1/auth/login", body(http.StatusOK, func(r request, in protocol.LoginRequest) (any, error) {
		return auth.Login(r.Context(), in)
	}))
	r.Post("/api/v1/auth/refresh", body(http.StatusOK, func(r request, in protocol.RefreshRequest) (any, error) {
		return auth.Refresh(r.Context(), in)
	}))
	r.Post("/api/v1/auth/logout", body(http.StatusOK, func(r request, in protocol.LogoutRequest) (any, error) {
		return ack(auth.Logout(r.Context(), in))
	}))
}

func mountAccount(r chi.Router, auth *service.AuthService) {
	r.Get("/api/v1/auth/me", endpoint(http.StatusOK, func(r request) (any, error) {
		return protocol.MeResponse{User: r.user}, nil
	}))
	r.Patch("/api/v1/users/me", body(http.StatusOK, func(r request, in protocol.UpdateProfileRequest) (any, error) {
		user, err := auth.UpdateProfile(r.Context(), r.user.ID, in)
		return protocol.MeResponse{User: user}, err
	}))
	r.Post("/api/v1/auth/password", body(http.StatusOK, func(r request, in protocol.ChangePasswordRequest) (any, error) {
		return ack(auth.ChangePassword(r.Context(), r.user.ID, r.sessionID, in))
	}))
	r.Get("/api/v1/auth/sessions", endpoint(http.StatusOK, func(r request) (any, error) {
		sessions, err := auth.ListSessions(r.Context(), r.user.ID, r.sessionID)
		return protocol.ListSessionsResponse{Sessions: sessions}, err
	}))
	r.Delete("/api/v1/auth/sessions/{id}", endpoint(http.StatusOK, func(r request) (any, error) {
		return ack(auth.RevokeSession(r.Context(), r.user.ID, r.id))
	}))
}
