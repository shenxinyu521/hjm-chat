package bus

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http/httptest"
	"runtime/pprof"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Exercise the network protocol with an independent RESP2 decoder. Every
// connection must complete the configured handshake before issuing commands.
type fakeRedis struct {
	listener net.Listener
	stopped  chan struct{}
	once     sync.Once
	clients  sync.WaitGroup
	mu       sync.Mutex
	subs     map[net.Conn]map[string]bool
	counts   map[string]int
	auth     []string
	db       string
	silent   string // suppress one command's replies to simulate a stalled peer
}

func startFakeRedis(t *testing.T, addr string, auth []string, db string) *fakeRedis {
	t.Helper()
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	return serveFakeRedis(t, ln, auth, db)
}

func serveFakeRedis(t *testing.T, ln net.Listener, auth []string, db string) *fakeRedis {
	t.Helper()
	s := &fakeRedis{
		listener: ln, stopped: make(chan struct{}),
		subs: make(map[net.Conn]map[string]bool), counts: make(map[string]int),
		auth: auth, db: db,
	}
	go func() {
		defer close(s.stopped)
		for {
			conn, err := ln.Accept()
			if err != nil {
				if !errors.Is(err, net.ErrClosed) {
					t.Errorf("accept: %v", err)
				}
				return
			}
			s.mu.Lock()
			s.subs[conn] = make(map[string]bool)
			s.mu.Unlock()
			s.clients.Go(func() { s.handle(t, conn) })
		}
	}()
	t.Cleanup(func() { s.stop(t) })
	return s
}

func (s *fakeRedis) stop(t *testing.T) {
	t.Helper()
	s.once.Do(func() {
		if err := s.listener.Close(); err != nil {
			t.Error(err)
		}
		<-s.stopped
		s.mu.Lock()
		for conn := range s.subs {
			if err := conn.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
				t.Error(err)
			}
		}
		s.mu.Unlock()
		s.clients.Wait()
	})
}

func (s *fakeRedis) addr() string { return s.listener.Addr().String() }

func (s *fakeRedis) count(key string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if key == "connections" {
		return len(s.subs)
	}
	return s.counts[key]
}

func (s *fakeRedis) wait(t *testing.T, key string, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for s.count(key) != want {
		if time.Now().After(deadline) {
			t.Fatalf("%s: got %d, want %d", key, s.count(key), want)
		}
		time.Sleep(time.Millisecond)
	}
}

func readFakeCommand(r *bufio.Reader) ([]string, error) {
	size := func(prefix byte, limit int) (int, error) {
		line, err := r.ReadString('\n')
		if err != nil {
			return 0, err
		}
		if len(line) < 4 || line[0] != prefix || !strings.HasSuffix(line, "\r\n") {
			return 0, errors.New("invalid command header")
		}
		n, err := strconv.Atoi(line[1 : len(line)-2])
		if err != nil || n < 0 || n > limit {
			return 0, errors.New("invalid command length")
		}
		return n, nil
	}
	n, err := size('*', 3)
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, errors.New("empty command")
	}
	args := make([]string, n)
	for i := range args {
		length, err := size('$', 1<<20)
		if err != nil {
			return nil, err
		}
		b := make([]byte, length+2)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, err
		}
		if string(b[length:]) != "\r\n" {
			return nil, errors.New("unterminated bulk string")
		}
		args[i] = string(b[:length])
	}
	return args, nil
}

func (s *fakeRedis) handle(t *testing.T, c net.Conn) {
	defer func() {
		s.mu.Lock()
		delete(s.subs, c)
		s.mu.Unlock()
		if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			t.Error(err)
		}
	}()
	r := bufio.NewReader(c)
	var handshake [][]string
	if s.auth != nil {
		handshake = append(handshake, append([]string{"AUTH"}, s.auth...))
	}
	if s.db != "" {
		handshake = append(handshake, []string{"SELECT", s.db})
	}
	handshake = append(handshake, []string{"PING"})
	for {
		args, err := readFakeCommand(r)
		if err != nil {
			// Closing a socket with an unread final UNSUBSCRIBE acknowledgement
			// can signal an RST instead of a FIN to the peer.
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) && !errors.Is(err, syscall.ECONNRESET) {
				t.Errorf("fake Redis read: %v", err)
			}
			return
		}
		if len(handshake) > 0 {
			if !slices.Equal(args, handshake[0]) {
				// Deliberately reflect the secret. The client must redact it.
				if _, err := fmt.Fprintf(c, "-ERR rejected %s\r\n", strings.Join(args, " ")); err != nil {
					t.Error(err)
				}
				return
			}
			handshake = handshake[1:]
		}
		if err := s.reply(c, args); err != nil {
			return // A client may cancel or close while a reply is in flight.
		}
	}
}

func fakeBulk(b string) string {
	return fmt.Sprintf("$%d\r\n%s\r\n", len(b), b)
}

// Serialize replies and message pushes on each TCP stream like Redis does.
func (s *fakeRedis) reply(c net.Conn, args []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cmd := args[0]
	s.counts[cmd]++
	if cmd == s.silent {
		return nil
	}
	var reply string
	switch cmd {
	case "AUTH", "SELECT":
		reply = "+OK\r\n"
	case "PING":
		reply = "+PONG\r\n"
	case "SUBSCRIBE", "UNSUBSCRIBE":
		if len(args) != 2 {
			return errors.New("missing channel")
		}
		channel := args[1]
		s.counts[cmd+" "+channel]++
		if cmd == "SUBSCRIBE" {
			s.subs[c][channel] = true
		} else {
			delete(s.subs[c], channel)
		}
		reply = "*3\r\n" + fakeBulk(strings.ToLower(cmd)) + fakeBulk(channel) + fmt.Sprintf(":%d\r\n", len(s.subs[c]))
	case "PUBLISH":
		if len(args) != 3 || len(s.subs[c]) != 0 {
			return errors.New("invalid publish on subscribed connection")
		}
		n := 0
		for peer, channels := range s.subs {
			if channels[args[1]] {
				frame := "*3\r\n" + fakeBulk("message") + fakeBulk(args[1]) + fakeBulk(args[2])
				if _, err := io.WriteString(peer, frame); err == nil {
					n++
				}
			}
		}
		reply = fmt.Sprintf(":%d\r\n", n)
	default:
		reply = "-ERR unsupported command\r\n"
	}
	_, err := io.WriteString(c, reply)
	return err
}

func redisClient(t *testing.T, raw string) *RedisBus {
	t.Helper()
	startup, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel() // The bus must survive cancellation of its startup context.
	b, err := NewRedisBus(startup, raw)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := b.Close(); err != nil {
			t.Error(err)
		}
	})
	return b
}

func TestRedisCrossNodeFanoutAndReferences(t *testing.T) {
	s := startFakeRedis(t, "", []string{"app", "p@ss:/word"}, "3")
	dsn := "redis://app:p%40ss%3A%2Fword@" + s.addr() + "/3"
	a, b := redisClient(t, dsn), redisClient(t, dsn)
	local, _ := subscribe(t, a, t.Context(), "room")
	first, cancel := subscribe(t, b, t.Context(), "room")
	second, stop := subscribe(t, b, t.Context(), "room")
	other, _ := subscribe(t, b, t.Context(), "other")
	for key, want := range map[string]int{
		"connections": 4, "AUTH": 4, "SELECT": 4, "PING": 4,
		"SUBSCRIBE hjm:bus:room": 2, "SUBSCRIBE hjm:bus:other": 1,
	} {
		if got := s.count(key); got != want {
			t.Fatalf("%s: got %d, want %d", key, got, want)
		}
	}
	payload := []byte("二进制\x00\r\n$42")
	if err := a.Publish(t.Context(), "room", payload); err != nil {
		t.Fatal(err)
	}
	want := bytes.Clone(payload)
	payload[0]++
	msg := receive(t, first, true)
	if !bytes.Equal(msg, want) {
		t.Fatal("payload corruption")
	}
	msg[0]++
	if !bytes.Equal(receive(t, second, true), want) || !bytes.Equal(receive(t, local, true), want) {
		t.Fatal("payload shared between subscribers")
	}
	cancel()
	cancel()
	receive(t, first, false)
	if err := b.Publish(t.Context(), "room", nil); err != nil {
		t.Fatal(err)
	}
	if len(receive(t, second, true)) != 0 || len(receive(t, local, true)) != 0 {
		t.Fatal("empty payload not delivered")
	}
	if s.count("UNSUBSCRIBE") != 0 {
		t.Fatal("unsubscribed while another local consumer remained")
	}
	stop()
	receive(t, second, false)
	s.wait(t, "UNSUBSCRIBE hjm:bus:room", 1)
	if err := a.Publish(t.Context(), "other", []byte("isolated")); err != nil {
		t.Fatal(err)
	}
	if got := string(receive(t, other, true)); got != "isolated" {
		t.Fatalf("cross-topic delivery: %q", got)
	}
}

func TestRedisSlowConsumerDoesNotBlock(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	b := redisClient(t, "redis://"+s.addr())
	slow, _ := subscribe(t, b, t.Context(), "room")
	fast, cancel := subscribe(t, b, t.Context(), "room")
	if cap(slow) != subscriberBuffer {
		t.Fatalf("unexpected queue size: %d", cap(slow))
	}
	for i := range subscriberBuffer + 2 {
		if err := b.Publish(t.Context(), "room", []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		if got := receive(t, fast, true); !bytes.Equal(got, []byte{byte(i)}) {
			t.Fatalf("fast subscriber missed event %d", i)
		}
	}
	for i := range subscriberBuffer {
		if got := receive(t, slow, true); !bytes.Equal(got, []byte{byte(i)}) {
			t.Fatalf("slow subscriber lost queued event %d", i)
		}
	}
	receive(t, slow, false)
	cancel()
	s.wait(t, "UNSUBSCRIBE hjm:bus:room", 1)
}

func TestRedisServerRestart(t *testing.T) {
	auth := []string{"sensitive"}
	s := startFakeRedis(t, "", auth, "0")
	addr := s.addr()
	dsn := "redis://:sensitive@" + addr + "/0"
	publisher, receiver := redisClient(t, dsn), redisClient(t, dsn)
	one, _ := subscribe(t, receiver, t.Context(), "one")
	two, _ := subscribe(t, receiver, t.Context(), "two")
	dead, cancel := subscribe(t, receiver, t.Context(), "dead")
	s.stop(t)
	cancel()
	receive(t, dead, false)
	if err := publisher.Publish(t.Context(), "one", nil); err == nil || strings.Contains(err.Error(), "sensitive") {
		t.Fatalf("expected redacted error during outage, got %v", err)
	}
	restarted := startFakeRedis(t, addr, auth, "0")
	restarted.wait(t, "SUBSCRIBE hjm:bus:one", 1)
	restarted.wait(t, "SUBSCRIBE hjm:bus:two", 1)
	if restarted.count("SUBSCRIBE") != 2 {
		t.Fatal("restored an inactive subscription")
	}
	for topic, events := range map[string]<-chan []byte{"one": one, "two": two} {
		// The receiver's separate publishing connection is stale after restart.
		for _, node := range []*RedisBus{publisher, receiver} {
			if err := node.Publish(t.Context(), topic, []byte(topic)); err != nil {
				t.Fatal(err)
			}
			if got := string(receive(t, events, true)); got != topic {
				t.Fatalf("reconnected %s got %q", topic, got)
			}
		}
	}
	if restarted.count("AUTH") != 3 || restarted.count("SELECT") != 3 {
		t.Fatal("did not authenticate and select on every new connection")
	}
}

func TestRedisURLAndRedaction(t *testing.T) {
	for _, raw := range []string{
		"", "https://name:sensitive@example.org", "redis://:sensitive@/0", "redis://name:sensitive@host:bad",
		"redis://:sensitive@host:65536", "redis://name:sensitive%zz@host", "redis://name:sensitive@host/1/2",
		"redis://:sensitive@host/-1", "redis://:sensitive@host/123456789101112", "redis://:sensitive@host/%0a",
		"redis://:sensitive@host#fragment", "redis://:sensitive@host:", "redis://user:sensitive%0D@host",
	} {
		if _, err := NewRedisBus(t.Context(), raw); err == nil || strings.Contains(err.Error(), "sensitive") {
			t.Fatalf("expected safe DSN error, got %v", err)
		}
	}
	ep, err := parseRedisURL("rediss://[::1]/5")
	if err != nil || ep.tls == nil || ep.addr != "[::1]:6379" || ep.db != "5" {
		t.Fatal("TLS/IPv6/default port DSN failed")
	}
	s := startFakeRedis(t, "", []string{"correct"}, "")
	if _, err := NewRedisBus(t.Context(), "redis://:sensitive@"+s.addr()); !errors.Is(err, errRedisRejected) ||
		strings.Contains(err.Error(), "sensitive") {
		t.Fatalf("unsafe or missing AUTH failure: %v", err)
	}
	s.wait(t, "connections", 0)
}

func TestRedisTLSVerifiesServerBeforeAuth(t *testing.T) {
	// Use httptest's private test certificate without changing system trust.
	certs := httptest.NewTLSServer(nil)
	defer certs.Close()
	_, err := NewRedisBus(t.Context(), "rediss://:sensitive@"+certs.Listener.Addr().String())
	var verify *tls.CertificateVerificationError
	if !errors.As(err, &verify) || strings.Contains(err.Error(), "sensitive") {
		t.Fatalf("expected safe certificate verification failure, got %v", err)
	}

	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := serveFakeRedis(t, tls.NewListener(ln, certs.TLS.Clone()), []string{"sensitive"}, "1")
	ep, err := parseRedisURL("rediss://:sensitive@" + s.addr() + "/1")
	if err != nil {
		t.Fatal(err)
	}
	ep.tls.RootCAs = x509.NewCertPool()
	ep.tls.RootCAs.AddCert(certs.Certificate())
	conn, err := ep.dial(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	conn.close()
	s.wait(t, "connections", 0)
	if s.count("AUTH") != 1 || s.count("SELECT") != 1 || s.count("PING") != 1 {
		t.Fatal("incomplete TLS startup handshake")
	}
}

func TestRedisContextAndClose(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	dsn := "redis://" + s.addr()
	b := redisClient(t, dsn)
	ctx, cancel := context.WithCancel(t.Context())
	ch, _ := subscribe(t, b, ctx, "room")
	cancel()
	receive(t, ch, false)
	s.wait(t, "UNSUBSCRIBE hjm:bus:room", 1)
	check := func(ctx context.Context, topic string, want error) {
		t.Helper()
		if err := b.Publish(ctx, topic, nil); !errors.Is(err, want) {
			t.Fatalf("Publish: got %v, want %v", err, want)
		}
		if _, _, err := b.Subscribe(ctx, topic); !errors.Is(err, want) {
			t.Fatalf("Subscribe: got %v, want %v", err, want)
		}
	}
	check(ctx, "room", context.Canceled)
	check(t.Context(), "", ErrTopic)
	if _, err := NewRedisBus(ctx, dsn); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	active, stop := subscribe(t, b, t.Context(), "room")
	for range 2 {
		if err := b.Close(); err != nil {
			t.Error(err)
		}
	}
	stop()
	receive(t, active, false)
	check(t.Context(), "room", ErrClosed)
	s.wait(t, "connections", 0)
	var stacks bytes.Buffer
	if err := pprof.Lookup("goroutine").WriteTo(&stacks, 2); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stacks.String(), "(*RedisBus).subscribeLoop(") || strings.Contains(stacks.String(), "(*RedisBus).listen.func") {
		t.Fatal("subscription worker still running after Close")
	}
}

func (s *fakeRedis) silence(cmd string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.silent = cmd
}

func TestRedisStalledOperations(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	dsn := "redis://" + s.addr()
	expect := func(ch <-chan error, want error) {
		t.Helper()
		select {
		case err := <-ch:
			if !errors.Is(err, want) {
				t.Fatalf("got %v, want %v", err, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("operation blocked, want %v", want)
		}
	}
	res := make(chan error, 1)
	s.silence("PING")
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		_, err := NewRedisBus(ctx, dsn)
		res <- err
	}()
	s.wait(t, "PING", 1)
	cancel()
	expect(res, context.Canceled)
	s.wait(t, "connections", 0)

	s.silence("PUBLISH")
	b := redisClient(t, dsn)
	ctx, cancel = context.WithCancel(t.Context())
	go func() { res <- b.Publish(ctx, "room", nil) }()
	s.wait(t, "PUBLISH", 1)
	// The command connection is busy. A caller waiting for it must also
	// respect cancellation, and subscriptions must still be usable.
	queued, stop := context.WithCancel(t.Context())
	waiter := make(chan error, 1)
	go func() { waiter <- b.Publish(queued, "room", nil) }()
	live, _ := subscribe(t, b, t.Context(), "room")
	stop()
	expect(waiter, context.Canceled)
	cancel()
	expect(res, context.Canceled)
	s.silence("")
	if err := b.Publish(t.Context(), "room", []byte("new connection")); err != nil {
		t.Fatal(err)
	}
	if got := string(receive(t, live, true)); got != "new connection" || s.count("PUBLISH") != 2 {
		t.Fatalf("unexpected publish retry or delivery: %q", got)
	}

	s.silence("SUBSCRIBE")
	go func() {
		_, _, err := b.Subscribe(t.Context(), "pending")
		res <- err
	}()
	s.wait(t, "SUBSCRIBE", 2)
	s.silence("PUBLISH")
	go func() { waiter <- b.Publish(t.Context(), "room", nil) }()
	s.wait(t, "PUBLISH", 3)
	closed := make(chan error, 1)
	go func() { closed <- b.Close() }()
	expect(closed, nil)
	expect(res, ErrClosed)
	expect(waiter, ErrClosed)
	receive(t, live, false)
	s.wait(t, "connections", 0)
}

func TestRedisConcurrentPublishSubscribeCancelAndClose(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	b := redisClient(t, "redis://"+s.addr())
	const clients = 24
	var workers, ready sync.WaitGroup
	start := make(chan struct{})
	ready.Add(clients)
	for i := range clients {
		workers.Go(func() {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			ch, unsubscribe, err := b.Subscribe(ctx, "shared")
			ready.Done()
			if err != nil {
				t.Error(err)
				return
			}
			<-start
			for j := range 10 {
				err := b.Publish(t.Context(), "shared", []byte{byte(i), byte(j)})
				if err != nil && !errors.Is(err, ErrClosed) {
					t.Error(err)
				}
				if j == i%5 {
					cancel()
				}
				if j == 2 {
					unsubscribe()
				}
				if j == 5 && i%4 == 0 {
					if err := b.Close(); err != nil {
						t.Error(err)
					}
				}
				_, stop, err := b.Subscribe(t.Context(), "temporary")
				if err == nil {
					stop()
				} else if !errors.Is(err, ErrClosed) {
					t.Error(err)
				}
			}
			for range ch {
			}
		})
	}
	ready.Wait()
	if s.count("SUBSCRIBE hjm:bus:shared") != 1 {
		t.Error("duplicate initial subscription")
	}
	close(start)
	finished := make(chan struct{})
	go func() { workers.Wait(); close(finished) }()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("concurrent operation blocked")
	}
	s.wait(t, "connections", 0)
}

func TestRedisInvalidResponses(t *testing.T) {
	for _, frame := range []string{
		"*3\r\n$7\r\nmessage\r\n$12\r\nhjm:bus:room\r\n$999999999\r\n",
		"*3\r\n$7\r\nmessage\r\n$12\r\nhjm:bus:room\r\n$1\r\nabc",
		"*3\r\n$7\r\nmessage\r\n$4\r\nroom\r\n$1\r\nx\r\n",
		"*3\r\n$-1\r\n", "*2\r\n", "*3\n", "-ERR sensitive\r\n",
		strings.Repeat("x", 8192) + "\r\n",
	} {
		c := &redisConn{r: bufio.NewReader(strings.NewReader(frame))}
		if _, err := c.readEvent(); err == nil || strings.Contains(err.Error(), "sensitive") {
			t.Fatalf("unexpected Redis frame error: %v", err)
		}
	}
}

func TestRedisReconcilePendingChangesOnReconnect(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	addr := s.addr()
	b := redisClient(t, "redis://"+addr)
	keep, _ := subscribe(t, b, t.Context(), "keep")
	left, leave := subscribe(t, b, t.Context(), "left")
	s.silence("SUBSCRIBE")
	ctx, cancel := context.WithCancel(t.Context())
	cancelled := make(chan error, 1)
	go func() {
		_, _, err := b.Subscribe(ctx, "replace")
		cancelled <- err
	}()
	s.wait(t, "SUBSCRIBE", 3)
	leave()
	receive(t, left, false)
	cancel()
	select {
	case err := <-cancelled:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel before acknowledgement: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("subscribe ignored cancellation")
	}

	// The stuck acknowledgement and all queued changes belong to the old
	// connection. Rebuild the desired subscriptions from live members only.
	s.stop(t)
	restored := startFakeRedis(t, addr, nil, "")
	replacement, _ := subscribe(t, b, t.Context(), "replace")
	restored.wait(t, "SUBSCRIBE hjm:bus:keep", 1)
	for topic, ch := range map[string]<-chan []byte{"keep": keep, "replace": replacement} {
		if err := b.Publish(t.Context(), topic, []byte(topic)); err != nil {
			t.Fatal(err)
		}
		if got := string(receive(t, ch, true)); got != topic {
			t.Fatalf("after reconciliation, got %q for %q", got, topic)
		}
	}
	if restored.count("SUBSCRIBE") != 2 || restored.count("UNSUBSCRIBE") != 0 {
		t.Fatal("replayed a stale subscription change")
	}
	if err := b.Close(); err != nil {
		t.Fatal(err)
	}
	restored.wait(t, "connections", 0)
}

func TestRedisCloseDuringReconnectHandshake(t *testing.T) {
	s := startFakeRedis(t, "", nil, "")
	b := redisClient(t, "redis://"+s.addr())
	live, _ := subscribe(t, b, t.Context(), "live")
	s.mu.Lock()
	s.silent = "PING"
	for c, topics := range s.subs {
		if len(topics) > 0 {
			if err := c.Close(); err != nil {
				t.Error(err)
			}
		}
	}
	s.mu.Unlock()
	s.wait(t, "PING", 3)
	done := make(chan error, 1)
	go func() { done <- b.Close() }()
	select {
	case err := <-done:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not interrupt reconnect handshake")
	}
	receive(t, live, false)
	s.wait(t, "connections", 0)
}
