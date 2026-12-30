package bus

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	redisPrefix  = "hjm:bus:"
	redisTimeout = 5 * time.Second
	// Bound allocations before reading a bulk string from the network.
	maxRedisBulk = 16 << 20
)

var (
	errRedisURL      = errors.New("expected redis:// or rediss:// with a host, optional port and non-negative database number")
	errRedisProtocol = errors.New("invalid Redis response")
	errRedisRejected = errors.New("Redis rejected command")
)

type redisEndpoint struct {
	addr, db string
	auth     []string
	tls      *tls.Config
}

// ValidateRedisURL checks the same DSN accepted by NewRedisBus without dialing.
func ValidateRedisURL(raw string) error {
	_, err := parseRedisURL(raw)
	return err
}

func parseRedisURL(raw string) (redisEndpoint, error) {
	// url.Parse errors can contain the entire URL, including userinfo.
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "redis" && u.Scheme != "rediss") || u.Hostname() == "" ||
		strings.IndexFunc(raw, unicode.IsControl) >= 0 || strings.ContainsAny(raw, "?#") || strings.HasSuffix(u.Host, ":") {
		return redisEndpoint{}, errRedisURL
	}
	host, port := u.Hostname(), u.Port()
	if strings.IndexFunc(host, unicode.IsControl) >= 0 || strings.IndexFunc(host, unicode.IsSpace) >= 0 {
		return redisEndpoint{}, errRedisURL
	}
	if strings.HasPrefix(u.Host, "[") || strings.Contains(host, ":") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() || !strings.HasPrefix(u.Host, "[") {
			return redisEndpoint{}, errRedisURL
		}
	}
	if port == "" {
		port = "6379"
	}
	if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
		return redisEndpoint{}, errRedisURL
	}
	ep := redisEndpoint{addr: net.JoinHostPort(host, port)}
	if u.Scheme == "rediss" {
		ep.tls = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	if u.User != nil {
		user := u.User.Username()
		password, ok := u.User.Password()
		if !ok || strings.IndexFunc(user, unicode.IsControl) >= 0 || strings.IndexFunc(password, unicode.IsControl) >= 0 {
			return redisEndpoint{}, errRedisURL
		}
		if user == "" {
			ep.auth = []string{"AUTH", password}
		} else {
			ep.auth = []string{"AUTH", user, password}
		}
	}
	if db := strings.TrimPrefix(u.Path, "/"); db != "" {
		n, err := strconv.ParseUint(db, 10, 31)
		if err != nil {
			return redisEndpoint{}, errRedisURL
		}
		ep.db = strconv.FormatUint(n, 10)
	}
	return ep, nil
}

type redisConn struct {
	net.Conn
	r *bufio.Reader
}

func (ep redisEndpoint) dial(ctx context.Context) (*redisConn, error) {
	ctx, cancel := context.WithTimeout(ctx, redisTimeout)
	defer cancel()
	var conn net.Conn
	var err error
	if ep.tls != nil {
		dialer := tls.Dialer{Config: ep.tls}
		conn, err = dialer.DialContext(ctx, "tcp", ep.addr)
	} else {
		conn, err = (&net.Dialer{}).DialContext(ctx, "tcp", ep.addr)
	}
	if err != nil {
		return nil, fmt.Errorf("dial Redis: %w", err)
	}
	c := &redisConn{Conn: conn, r: bufio.NewReader(conn)}
	err = c.run(ctx, func() error {
		if ep.auth != nil {
			if err := c.expect("+OK", ep.auth...); err != nil {
				return fmt.Errorf("Redis AUTH: %w", err)
			}
		}
		if ep.db != "" {
			if err := c.expect("+OK", "SELECT", ep.db); err != nil {
				return fmt.Errorf("Redis SELECT: %w", err)
			}
		}
		return c.expect("+PONG", "PING")
	})
	if err != nil {
		c.close()
		return nil, fmt.Errorf("initialize Redis connection: %w", err)
	}
	return c, nil
}

func (c *redisConn) close() {
	if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		slog.Debug("close Redis connection", "error", err)
	}
}

// Cancel a blocked read or write without leaving a deadline on an idle socket.
func (c *redisConn) run(ctx context.Context, fn func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, c.close)
	err := fn()
	if !stop() {
		return ctx.Err()
	}
	return err
}

func (c *redisConn) send(args ...string) error {
	cmd := fmt.Appendf(nil, "*%d\r\n", len(args))
	for _, arg := range args {
		cmd = fmt.Appendf(cmd, "$%d\r\n", len(arg))
		cmd = append(cmd, arg...)
		cmd = append(cmd, '\r', '\n')
	}
	if _, err := c.Write(cmd); err != nil {
		return fmt.Errorf("write Redis command: %w", err)
	}
	return nil
}

func (c *redisConn) expect(want string, args ...string) error {
	if err := c.send(args...); err != nil {
		return err
	}
	line, err := c.line()
	if err != nil {
		return err
	}
	if string(line) != want {
		return errRedisProtocol
	}
	return nil
}

// Only parse the RESP2 shapes used here. Never propagate server-supplied
// error text: even an AUTH error could echo the submitted credentials.
func (c *redisConn) line() ([]byte, error) {
	line, err := c.r.ReadSlice('\n')
	if err != nil {
		return nil, fmt.Errorf("read Redis reply: %w", err)
	}
	if len(line) < 3 || line[len(line)-2] != '\r' {
		return nil, errRedisProtocol
	}
	if line[0] == '-' {
		return nil, errRedisRejected
	}
	return line[:len(line)-2], nil
}

func (c *redisConn) number(kind byte) (int, error) {
	line, err := c.line()
	if err != nil {
		return 0, err
	}
	if line[0] != kind {
		return 0, errRedisProtocol
	}
	n, err := strconv.ParseUint(string(line[1:]), 10, 31)
	if err != nil {
		return 0, errRedisProtocol
	}
	return int(n), nil
}

func (c *redisConn) bulk() ([]byte, error) {
	n, err := c.number('$')
	if err != nil {
		return nil, err
	}
	if n > maxRedisBulk {
		return nil, errRedisProtocol
	}
	b := make([]byte, n+2)
	if _, err := io.ReadFull(c.r, b); err != nil {
		return nil, fmt.Errorf("read Redis bulk string: %w", err)
	}
	if b[n] != '\r' || b[n+1] != '\n' {
		return nil, errRedisProtocol
	}
	return b[:n], nil
}

type redisEvent struct {
	kind, topic string
	payload     []byte
}

func (c *redisConn) readEvent() (redisEvent, error) {
	n, err := c.number('*')
	if err != nil {
		return redisEvent{}, err
	}
	if n != 3 {
		return redisEvent{}, errRedisProtocol
	}
	kind, err := c.bulk()
	if err != nil {
		return redisEvent{}, err
	}
	channel, err := c.bulk()
	if err != nil {
		return redisEvent{}, err
	}
	topic, ok := bytes.CutPrefix(channel, []byte(redisPrefix))
	if !ok || len(topic) == 0 {
		return redisEvent{}, errRedisProtocol
	}
	event := redisEvent{kind: string(kind), topic: string(topic)}
	switch event.kind {
	case "message":
		event.payload, err = c.bulk()
	case "subscribe", "unsubscribe":
		_, err = c.number(':')
	default:
		return redisEvent{}, errRedisProtocol
	}
	return event, err
}

// RedisBus uses a serialized command connection and a separate Pub/Sub
// connection. The startup context only governs the initial connectivity check.
type RedisBus struct {
	ep      redisEndpoint
	ctx     context.Context
	cancel  context.CancelFunc
	once    sync.Once
	pub     chan *redisConn
	workers sync.WaitGroup

	// Never hold mu during network I/O. Only the subscription loop consumes
	// changes, in the order that local first/last subscribers were observed.
	mu      sync.Mutex
	subConn *redisConn
	topics  map[string]*redisTopic
	changes []redisChange
	wake    chan struct{}
}

type redisTopic struct {
	subs  map[*subscription]struct{}
	ready chan struct{} // nil after the server acknowledges SUBSCRIBE
}

type redisChange struct {
	topic string
	group *redisTopic // nil means UNSUBSCRIBE
}

var _ EventBus = (*RedisBus)(nil)

func NewRedisBus(ctx context.Context, rawURL string) (*RedisBus, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ep, err := parseRedisURL(rawURL)
	if err != nil {
		return nil, err
	}
	conn, err := ep.dial(ctx)
	if err != nil {
		return nil, err
	}
	lifetime, cancel := context.WithCancel(context.Background())
	b := &RedisBus{
		ep: ep, ctx: lifetime, cancel: cancel,
		pub: make(chan *redisConn, 1), wake: make(chan struct{}, 1),
		topics: make(map[string]*redisTopic),
	}
	b.pub <- conn
	b.workers.Go(b.subscribeLoop)
	return b, nil
}

func (b *RedisBus) check(ctx context.Context, topic string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if b.ctx.Err() != nil {
		return ErrClosed
	}
	if topic == "" {
		return ErrTopic
	}
	if len(topic) > maxRedisBulk-len(redisPrefix) {
		return errors.New("Redis channel too large")
	}
	return nil
}

func (b *RedisBus) Publish(ctx context.Context, topic string, payload []byte) error {
	if err := b.check(ctx, topic); err != nil {
		return err
	}
	if len(payload) > maxRedisBulk {
		return errors.New("Redis payload too large")
	}
	var c *redisConn
	select {
	case c = <-b.pub:
		defer func() { b.pub <- c }()
	case <-ctx.Done():
		return ctx.Err()
	case <-b.ctx.Done():
		return ErrClosed
	}
	if err := b.check(ctx, topic); err != nil {
		return err
	}
	op, cancel := context.WithTimeout(ctx, redisTimeout)
	defer cancel()
	stop := context.AfterFunc(b.ctx, cancel)
	defer stop()

	// Probe a reused connection before sending. If the PUBLISH reply itself
	// is lost, the outcome is unknown and replay could duplicate the event.
	if c != nil {
		if err := c.run(op, func() error { return c.expect("+PONG", "PING") }); err != nil {
			c.close()
			c = nil
		}
	}
	var err error
	if c == nil {
		c, err = b.ep.dial(op)
	}
	if err == nil {
		err = c.run(op, func() error {
			if err := c.send("PUBLISH", redisPrefix+topic, string(payload)); err != nil {
				return err
			}
			_, err := c.number(':')
			return err
		})
		if err != nil {
			c.close()
			c = nil
		}
	}
	if err != nil {
		if b.ctx.Err() != nil {
			return ErrClosed
		}
		return fmt.Errorf("Redis PUBLISH: %w", err)
	}
	return nil
}

func (b *RedisBus) Subscribe(ctx context.Context, topic string) (<-chan []byte, func(), error) {
	b.mu.Lock()
	if err := b.check(ctx, topic); err != nil {
		b.mu.Unlock()
		return nil, nil, err
	}
	group := b.topics[topic]
	if group == nil {
		group = &redisTopic{make(map[*subscription]struct{}), make(chan struct{})}
		b.topics[topic] = group
		b.enqueue(topic, group)
	}
	ready := group.ready
	sub := &subscription{events: make(chan []byte, subscriberBuffer)}
	group.subs[sub] = struct{}{}
	cancel := func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.remove(topic, sub)
	}
	b.workers.Add(1)
	sub.stop = context.AfterFunc(ctx, func() {
		defer b.workers.Done()
		cancel()
	})
	b.mu.Unlock()

	// Do not let an immediate publish race the server's first SUBSCRIBE.
	if ready != nil {
		select {
		case <-ready:
		case <-ctx.Done():
		case <-b.ctx.Done():
		case <-time.After(redisTimeout):
			cancel()
			return nil, nil, fmt.Errorf("Redis SUBSCRIBE: %w", context.DeadlineExceeded)
		}
	}
	if err := b.check(ctx, topic); err != nil {
		cancel()
		return nil, nil, err
	}
	return sub.events, cancel, nil
}

// enqueue and remove require b.mu. A coalesced wakeup suffices because the
// complete list of transitions is held under the same lock as the topics.
func (b *RedisBus) enqueue(topic string, group *redisTopic) {
	if b.subConn != nil {
		b.changes = append(b.changes, redisChange{topic, group})
	}
	select {
	case b.wake <- struct{}{}:
	default:
	}
}

func (b *RedisBus) remove(topic string, sub *subscription) {
	group := b.topics[topic]
	if group == nil {
		return
	}
	if _, ok := group.subs[sub]; !ok {
		return
	}
	delete(group.subs, sub)
	if sub.stop() {
		b.workers.Done()
	}
	close(sub.events)
	if len(group.subs) == 0 {
		delete(b.topics, topic)
		if b.ctx.Err() == nil {
			b.enqueue(topic, nil)
		}
	}
}

func (b *RedisBus) deliver(event redisEvent) {
	b.mu.Lock()
	defer b.mu.Unlock()
	group := b.topics[event.topic]
	if group == nil || group.ready != nil {
		return // Includes messages queued before a cancel/resubscribe.
	}
	for sub := range group.subs {
		select {
		case sub.events <- bytes.Clone(event.payload):
		default:
			b.remove(event.topic, sub)
		}
	}
}

func (b *RedisBus) Close() error {
	b.once.Do(func() {
		b.mu.Lock()
		b.cancel()
		subConn := b.subConn
		for topic, group := range b.topics {
			for sub := range group.subs {
				b.remove(topic, sub)
			}
		}
		b.changes = nil
		b.mu.Unlock()
		if subConn != nil {
			// Also interrupt a SUBSCRIBE write blocked by an unresponsive peer.
			subConn.close()
		}
		if c := <-b.pub; c != nil {
			c.close()
		}
		b.workers.Wait()
	})
	return nil
}

func (b *RedisBus) subscribeLoop() {
	const initial = 50 * time.Millisecond
	delay := initial
	for b.ctx.Err() == nil {
		b.mu.Lock()
		idle := len(b.topics) == 0
		b.mu.Unlock()
		if idle {
			select {
			case <-b.ctx.Done():
				return
			case <-b.wake:
				continue
			}
		}
		c, err := b.ep.dial(b.ctx)
		if err == nil {
			started := time.Now()
			err = b.listen(c)
			if time.Since(started) >= redisTimeout {
				delay = initial
			}
		}
		if b.ctx.Err() != nil {
			return
		}
		slog.WarnContext(b.ctx, "Redis subscription disconnected", "error", err, "retry_in", delay)
		select {
		case <-b.ctx.Done():
			return
		case <-time.After(delay):
			delay = min(2*delay, 2*time.Second)
		}
	}
}

func (b *RedisBus) nextChange() (redisChange, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.changes) == 0 {
		return redisChange{}, false
	}
	next := b.changes[0]
	b.changes[0] = redisChange{}
	b.changes = b.changes[1:]
	return next, true
}

func (b *RedisBus) listen(c *redisConn) error {
	b.mu.Lock()
	b.subConn = c
	for topic, group := range b.topics {
		b.changes = append(b.changes, redisChange{topic, group})
	}
	b.mu.Unlock()

	// The reader exclusively owns the RESP decoder. The loop below orders
	// acknowledgements with message delivery, including during resubscription.
	frames := make(chan redisEvent)
	stop := make(chan struct{})
	var readErr error
	go func() {
		defer close(frames)
		for {
			event, err := c.readEvent()
			if err != nil {
				readErr = err
				return
			}
			select {
			case frames <- event:
			case <-stop:
				return
			}
		}
	}()
	defer func() {
		b.mu.Lock()
		b.subConn = nil
		b.changes = nil
		for _, group := range b.topics {
			if group.ready == nil {
				group.ready = make(chan struct{})
			}
		}
		b.mu.Unlock()
		close(stop)
		c.close()
		for range frames {
			// Wait for the reader to exit before reconnecting.
		}
	}()

	var pending redisChange
	var want string
	for {
		if want == "" {
			if change, ok := b.nextChange(); ok {
				pending = change
				want = "subscribe"
				if change.group == nil {
					want = "unsubscribe"
				}
				// Bound the entire round trip, even if other topics remain busy.
				if err := c.SetDeadline(time.Now().Add(redisTimeout)); err != nil {
					return fmt.Errorf("set Redis subscription deadline: %w", err)
				}
				if err := c.send(strings.ToUpper(want), redisPrefix+change.topic); err != nil {
					return err
				}
			}
		}
		select {
		case <-b.ctx.Done():
			return ErrClosed
		case <-b.wake:
		case event, ok := <-frames:
			if !ok {
				return readErr
			}
			if event.kind == "message" {
				b.deliver(event)
				continue
			}
			if event.kind != want || event.topic != pending.topic {
				return errRedisProtocol
			}
			if err := c.SetDeadline(time.Time{}); err != nil {
				return fmt.Errorf("clear Redis subscription deadline: %w", err)
			}
			if pending.group != nil {
				b.mu.Lock()
				close(pending.group.ready)
				pending.group.ready = nil
				b.mu.Unlock()
			}
			pending = redisChange{}
			want = ""
		}
	}
}
