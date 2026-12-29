package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestServeDrainsInflightRequests(t *testing.T) {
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
	stop()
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
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
}
