package httpapi

import (
	"context"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

type RouterOptions struct {
	DB             Pinger
	AllowedOrigins []string
	TrustedProxies []netip.Prefix
	RateLimitRPM   int
	Services       *service.Services
	ClientWS       *ws.Client

	// Agent management endpoints share the REST timeout and authentication.
	MountAgentRoutes func(chi.Router, func(http.Handler) http.Handler, func(context.Context) (uuid.UUID, bool))
	AgentWSHandler   http.Handler

	// Uploads and downloads have their own 60-second timeout.
	MountAttachmentRoutes func(
		r chi.Router,
		requireAuth func(http.Handler) http.Handler,
		userIDFromCtx func(context.Context) (uuid.UUID, bool),
		tryAuth func(*http.Request) (uuid.UUID, bool),
	)
}

func NewRouter(opts RouterOptions) http.Handler {
	r := chi.NewRouter()
	r.Use(RequestID, SecurityHeaders, withClientIP(opts.TrustedProxies), AccessLog, Recoverer, cors(opts.AllowedOrigins))
	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		writeFailure(w, r, http.StatusNotFound, "not_found", "Route not found")
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		writeFailure(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
	})
	auth := AuthMiddleware(opts.Services.Auth)
	require := func(next http.Handler) http.Handler { return auth(RequireAuth(next)) }
	r.Group(func(rest chi.Router) {
		rest.Use(middleware.Timeout(15*time.Second), noStore)
		rest.Get("/api/v1/healthz", Health(opts.DB))
		publicAuth := rest
		if opts.RateLimitRPM > 0 {
			publicAuth = rest.With(NewRateLimiter(opts.RateLimitRPM, time.Now).limitAuth)
		}
		mountAuth(publicAuth, opts.Services.Auth)
		rest.Group(func(protected chi.Router) {
			protected.Use(require)
			mountAccount(protected, opts.Services.Auth)
			mountIM(protected, opts)
			mountAdmin(protected.With(RequireRole("owner", "admin")), opts)
		})
		if opts.MountAgentRoutes != nil {
			opts.MountAgentRoutes(rest, require, UserIDFromContext)
		}
	})
	if opts.MountAttachmentRoutes != nil {
		files := r.With(middleware.Timeout(60*time.Second), noStore)
		opts.MountAttachmentRoutes(files, require, UserIDFromContext, TryAuthFunc(opts.Services.Auth))
	}
	r.Get("/ws/client", opts.ClientWS.ServeHTTP)
	if opts.AgentWSHandler != nil {
		r.Get("/ws/agent", opts.AgentWSHandler.ServeHTTP)
	}
	return r
}

func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func cors(origins []string) func(http.Handler) http.Handler {
	allowed := slices.Clone(origins)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Add("Vary", "Origin")
			origin := r.Header.Get("Origin")
			if origin != "" && slices.Contains(allowed, origin) {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Expose-Headers", "X-Request-ID, Retry-After")
				headers := "Authorization, Content-Type"
				if r.Method == http.MethodOptions {
					w.Header().Add("Vary", "Access-Control-Request-Headers")
					for name := range strings.SplitSeq(r.Header.Get("Access-Control-Request-Headers"), ",") {
						if strings.EqualFold(strings.TrimSpace(name), "X-Request-ID") {
							headers += ", X-Request-ID"
							break
						}
					}
				}
				w.Header().Set("Access-Control-Allow-Headers", headers)
			} else if origin != "" && r.Method == http.MethodOptions {
				writeFailure(w, r, http.StatusForbidden, "forbidden", "Origin not allowed")
				return
			}
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
