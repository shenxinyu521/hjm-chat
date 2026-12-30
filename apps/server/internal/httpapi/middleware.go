package httpapi

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"
)

type requestIDKey struct{}
type clientIPKey struct{}

var validRequestID = regexp.MustCompile("^[a-zA-Z0-9._-]{1,64}$")

func RequestIDFromContext(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey{}).(string)
	return id
}

func RequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		values := r.Header.Values("X-Request-ID")
		var id string
		if len(values) == 1 && validRequestID.MatchString(values[0]) {
			id = values[0]
		} else {
			id = uuid.NewString()
		}
		w.Header().Set("X-Request-ID", id)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestIDKey{}, id)))
	})
}

func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// chi's Flush commits a response without recording the implicit 200. Make it
// explicit so recovery cannot append JSON to an already flushed stream.
type trackedFlusher struct {
	middleware.WrapResponseWriter
}

func (w trackedFlusher) Flush() {
	if w.Status() == 0 {
		w.WriteHeader(http.StatusOK)
	}
	w.WrapResponseWriter.(http.Flusher).Flush()
}

// Share status tracking between recovery and logging and retain the optional
// interfaces used by WebSocket upgrades and file downloads.
func trackResponse(w http.ResponseWriter, major int) middleware.WrapResponseWriter {
	if tracked, ok := w.(middleware.WrapResponseWriter); ok {
		return tracked
	}
	tracked := middleware.NewWrapResponseWriter(w, major)
	if _, ok := tracked.(http.Flusher); !ok {
		return tracked
	}
	f := trackedFlusher{tracked}
	if h, ok := tracked.(http.Hijacker); ok {
		if reader, ok := tracked.(io.ReaderFrom); ok {
			return struct {
				trackedFlusher
				http.Hijacker
				io.ReaderFrom
			}{f, h, reader}
		}
		return struct {
			trackedFlusher
			http.Hijacker
		}{f, h}
	}
	if p, ok := tracked.(http.Pusher); ok {
		return struct {
			trackedFlusher
			http.Pusher
		}{f, p}
	}
	return f
}

func Recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		response := trackResponse(w, r.ProtoMajor)
		defer func() {
			if recover() == nil {
				return
			}
			// Panic values may contain request bodies, credentials or URLs.
			slog.ErrorContext(r.Context(), "HTTP handler panicked",
				"request_id", RequestIDFromContext(r.Context()), "method", r.Method, "path", r.URL.Path)
			if response.Status() == 0 {
				response.Header().Del("Content-Length")
				writeFailure(response, r, http.StatusInternalServerError, "internal_error", "Internal server error")
			}
		}()
		next.ServeHTTP(response, r)
	})
}

func AccessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		response := trackResponse(w, r.ProtoMajor)
		next.ServeHTTP(response, r)
		status := response.Status()
		if status == http.StatusSwitchingProtocols && strings.HasPrefix(r.URL.Path, "/ws/") {
			return
		}
		if status == 0 {
			status = http.StatusOK
		}
		slog.InfoContext(r.Context(), "HTTP request",
			"request_id", RequestIDFromContext(r.Context()), "method", r.Method, "path", r.URL.Path,
			"status", status, "duration_ms", time.Since(start).Milliseconds(), "client_ip", requestIP(r))
	})
}

// Resolve the address once, so access logs, admin audit and rate limiting all
// use the same trusted boundary without rewriting the transport's RemoteAddr.
func withClientIP(proxies []netip.Prefix) func(http.Handler) http.Handler {
	trusted := slices.Clone(proxies)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ip := clientIP(r, trusted)
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), clientIPKey{}, ip)))
		})
	}
}

func requestIP(r *http.Request) string {
	if ip, ok := r.Context().Value(clientIPKey{}).(string); ok {
		return ip
	}
	return clientIP(r, nil)
}

func clientIP(r *http.Request, trustedProxies []netip.Prefix) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	peer = peer.WithZone("").Unmap()
	trusted := func(ip netip.Addr) bool {
		return slices.ContainsFunc(trustedProxies, func(prefix netip.Prefix) bool {
			return prefix.Contains(ip)
		})
	}
	if !trusted(peer) {
		return peer.String()
	}
	// Duplicate header fields form one ordered list. Never cross an invalid
	// hop to reach an arbitrary, potentially client-supplied address.
	for _, line := range slices.Backward(r.Header.Values("X-Forwarded-For")) {
		for {
			i := strings.LastIndexByte(line, ',')
			hop, err := netip.ParseAddr(strings.TrimSpace(line[i+1:]))
			if err != nil || hop.Zone() != "" {
				return peer.String()
			}
			if ip := hop.Unmap(); !trusted(ip) {
				return ip.String()
			}
			if i < 0 {
				break
			}
			line = line[:i]
		}
	}
	return peer.String()
}
