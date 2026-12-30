package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
)

func TestEventBusSelection(t *testing.T) {
	events, err := newEventBus(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := events.(*bus.MemoryBus); !ok {
		t.Fatalf("default event bus = %T", events)
	}
	if err := events.Close(); err != nil {
		t.Fatal(err)
	}
	if events, err := newEventBus(t.Context(), "redis://:sensitive@host:invalid"); events != nil || err == nil || strings.Contains(err.Error(), "sensitive") {
		t.Fatalf("configured Redis must fail safely without falling back: %T %v", events, err)
	}

	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := ln.Close(); err != nil {
			t.Error(err)
		}
	}()
	done := make(chan error, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			done <- err
			return
		}
		const ping = "*1\r\n$4\r\nPING\r\n"
		data := make([]byte, len(ping))
		if _, err = io.ReadFull(c, data); err == nil {
			if string(data) != ping {
				err = errors.New("missing startup PING")
			} else {
				_, err = io.WriteString(c, "+PONG\r\n")
			}
		}
		done <- errors.Join(err, c.Close())
	}()
	events, err = newEventBus(t.Context(), "redis://"+ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := events.(*bus.RedisBus); !ok {
		t.Errorf("configured event bus = %T", events)
	}
	if err := errors.Join(events.Close(), <-done); err != nil {
		t.Fatal(err)
	}
}

func TestServeDrainsInflightRequests(t *testing.T) {
	t.Run("shutdown signal", func(t *testing.T) { checkDrain(t, false) })
	t.Run("listener failure", func(t *testing.T) { checkDrain(t, true) })
}

func checkDrain(t *testing.T, failListener bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	entered, draining, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	srv := newHTTPServer(listener.Addr().String(), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		select {
		case <-release:
			w.WriteHeader(http.StatusNoContent)
		case <-r.Context().Done():
			t.Error("in-flight request was cancelled")
		case <-ctx.Done():
			t.Error("request did not drain before timeout")
		}
	}))
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 || srv.ReadHeaderTimeout != 5*time.Second || srv.IdleTimeout != 60*time.Second {
		t.Fatal("unexpected global HTTP timeouts for WebSockets")
	}
	srv.RegisterOnShutdown(func() { close(draining) })
	lifecycle, stop := context.WithCancel(ctx)
	defer stop()
	stopped, response := make(chan error, 1), make(chan error, 1)
	go func() { stopped <- serve(lifecycle, srv, listener) }()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+listener.Addr().String(), nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		res, err := client.Do(req)
		if err == nil {
			err = res.Body.Close()
			if res.StatusCode != http.StatusNoContent {
				err = errors.Join(err, fmt.Errorf("unexpected status %d", res.StatusCode))
			}
		}
		response <- err
	}()
	select {
	case <-entered:
	case err := <-response:
		t.Fatalf("request failed before shutdown: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if failListener {
		if err := listener.Close(); err != nil {
			t.Fatal(err)
		}
	} else {
		stop()
	}
	select {
	case <-draining:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case err := <-stopped:
		t.Fatalf("server stopped with an active request: %v", err)
	default:
	}
	close(release)
	if err := <-response; err != nil {
		t.Fatal(err)
	}
	if err := <-stopped; failListener {
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("lost listener failure: %v", err)
		}
	} else if err != nil {
		t.Fatal(err)
	}
}
