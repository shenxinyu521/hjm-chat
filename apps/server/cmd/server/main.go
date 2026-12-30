package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/agent"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/attachment"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/config"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/db"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/httpapi"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/ws"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		slog.Error("server stopped", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load configuration: %w", err)
	}
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	pool, err := db.Open(startup, cfg.DatabaseURL)
	if err != nil {
		return fmt.Errorf("connect to database: %w", err)
	}
	defer pool.Close()
	if err := db.Migrate(startup, pool); err != nil {
		return fmt.Errorf("initialize database: %w", err)
	}
	events, err := newEventBus(startup, cfg.RedisURL)
	cancel()
	if err != nil {
		return fmt.Errorf("initialize event bus: %w", err)
	}

	// serve drains HTTP before these defers run in reverse order. Both
	// WebSocket gateways may still publish events while they shut down.
	defer func() {
		if err := events.Close(); err != nil {
			slog.Error("close event bus", "error", err)
		}
	}()
	agents := agent.NewService(pool, events)
	gateway := agent.NewGateway(agents)
	defer gateway.Close()
	services := service.New(store.New(pool), cfg, events, service.Hooks{
		MessageCreated:  gateway.DispatchMessage,
		AgentRevoked:    gateway.AgentRevoked,
		OnlineAgents:    gateway,
		ApprovalDecider: gateway,
	})
	clientWS := ws.NewClient(services, cfg.CORSAllowedOrigins)
	defer clientWS.Close()
	attachments := attachment.NewService(pool, cfg)
	srv := newHTTPServer(cfg.ServerAddr, httpapi.NewRouter(httpapi.RouterOptions{
		DB:                    pool,
		AllowedOrigins:        cfg.CORSAllowedOrigins,
		RateLimitRPM:          cfg.RateLimitRPM,
		TrustedProxies:        cfg.TrustedProxies,
		Services:              services,
		ClientWS:              clientWS,
		MountAgentRoutes:      agent.NewHTTPHandler(agents).MountRoutes,
		AgentWSHandler:        gateway,
		MountAttachmentRoutes: attachment.NewHTTPHandler(attachments).MountRoutes,
	}))
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", srv.Addr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", srv.Addr, err)
	}
	slog.Info("HJM·CHAT listening", "addr", listener.Addr())
	return serve(ctx, srv, listener)
}

func newEventBus(startup context.Context, redisURL string) (bus.EventBus, error) {
	if redisURL == "" {
		slog.Info("event bus initialized", "event_bus", "memory")
		return bus.NewMemoryBus(), nil
	}
	events, err := bus.NewRedisBus(startup, redisURL)
	if err != nil {
		return nil, err
	}
	slog.Info("event bus initialized", "event_bus", "redis")
	return events, nil
}

func newHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

func serve(ctx context.Context, srv *http.Server, listener net.Listener) error {
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	var serveErr error
	select {
	case serveErr = <-done:
		if errors.Is(serveErr, http.ErrServerClosed) {
			return nil
		}
	case <-ctx.Done():
	}
	// Accept can fail permanently while previously accepted requests still
	// use the gateways, bus and pool. Drain them on either exit path.
	shutdown, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	shutdownErr := srv.Shutdown(shutdown)
	if shutdownErr != nil {
		shutdownErr = fmt.Errorf("shut down HTTP: %w", errors.Join(shutdownErr, srv.Close()))
	}
	if serveErr == nil {
		serveErr = <-done
	}
	if !errors.Is(serveErr, http.ErrServerClosed) {
		return errors.Join(fmt.Errorf("serve HTTP: %w", serveErr), shutdownErr)
	}
	return shutdownErr
}
