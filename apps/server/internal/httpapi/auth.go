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

type userKey struct{}

func userFromContext(ctx context.Context) (protocol.User, bool) {
	u, ok := ctx.Value(userKey{}).(protocol.User)
	return u, ok && u.ID != uuid.Nil
}

func UserIDFromContext(ctx context.Context) (uuid.UUID, bool) {
	u, ok := userFromContext(ctx)
	return u.ID, ok
}

func RoleFromContext(ctx context.Context) (protocol.Role, bool) {
	u, ok := userFromContext(ctx)
	return u.Role, ok
}

// AuthMiddleware validates a supplied Bearer credential against the live
// session. RequireAuth enforces its presence on protected routes.
func AuthMiddleware(auth *service.AuthService) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			headers := r.Header.Values("Authorization")
			if len(headers) == 0 {
				next.ServeHTTP(w, r)
				return
			}
			parts := strings.Fields(headers[0])
			if len(headers) != 1 || len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
				writeError(w, r, service.ErrUnauthorized)
				return
			}
			session, err := auth.Authenticate(r.Context(), parts[1])
			if err != nil {
				writeError(w, r, err)
				return
			}
			ctx := context.WithValue(r.Context(), userKey{}, session.User)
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
		err := auth.Logout(r.Context(), in)
		return protocol.AckResponse{Ok: err == nil}, err
	}))
}
