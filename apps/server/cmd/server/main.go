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
	cancel()

	events := bus.NewMemoryBus()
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
	select {
	case err := <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("serve HTTP: %w", err)
		}
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			return fmt.Errorf("shut down HTTP: %w", errors.Join(err, srv.Close()))
		}
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("stop HTTP listener: %w", err)
		}
	}
	return nil
}
