// Package bus provides best-effort event delivery; the database owns history.
package bus

import (
	"bytes"
	"context"
	"errors"
	"sync"
)

type EventBus interface {
	// ErrSlowConsumer signals a partial delivery. Healthy subscribers have
	// already received the event, so callers must not rebroadcast it blindly.
	Publish(ctx context.Context, topic string, payload []byte) error
	// The bus owns the channel. Context cancellation, explicit unsubscribe,
	// overflow and Close all end the subscription.
	Subscribe(ctx context.Context, topic string) (<-chan []byte, func(), error)
	Close() error
}

var (
	ErrClosed       = errors.New("event bus closed")
	ErrTopic        = errors.New("empty event topic")
	ErrSlowConsumer = errors.New("slow subscriber disconnected; resync required")
)

const subscriberBuffer = 64

type subscription struct {
	events chan []byte
	stop   func() bool
}

// MemoryBus serializes send and close under one lock. A full queue is closed
// instead of silently introducing a gap into that subscriber's stream.
type MemoryBus struct {
	mu     sync.Mutex
	topics map[string]map[*subscription]struct{}
	closed bool
}

var _ EventBus = (*MemoryBus)(nil)

func NewMemoryBus() *MemoryBus {
	return &MemoryBus{}
}

func (b *MemoryBus) Subscribe(ctx context.Context, topic string) (<-chan []byte, func(), error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if b.closed {
		return nil, nil, ErrClosed
	}
	if topic == "" {
		return nil, nil, ErrTopic
	}
	if b.topics == nil {
		b.topics = make(map[string]map[*subscription]struct{})
	}
	if b.topics[topic] == nil {
		b.topics[topic] = make(map[*subscription]struct{})
	}
	sub := &subscription{events: make(chan []byte, subscriberBuffer)}
	b.topics[topic][sub] = struct{}{}
	cancel := func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.remove(topic, sub)
	}
	sub.stop = context.AfterFunc(ctx, cancel)
	return sub.events, cancel, nil
}

// remove requires b.mu and may run more than once for a subscription.
func (b *MemoryBus) remove(topic string, sub *subscription) {
	subs := b.topics[topic]
	if _, ok := subs[sub]; !ok {
		return
	}
	delete(subs, sub)
	if len(subs) == 0 {
		delete(b.topics, topic)
	}
	sub.stop()
	close(sub.events)
}

func (b *MemoryBus) Publish(ctx context.Context, topic string, payload []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if b.closed {
		return ErrClosed
	}
	if topic == "" {
		return ErrTopic
	}
	var deliveryErr error
	for sub := range b.topics[topic] {
		select {
		case sub.events <- bytes.Clone(payload):
		default:
			b.remove(topic, sub)
			deliveryErr = ErrSlowConsumer
		}
	}
	return deliveryErr
}

func (b *MemoryBus) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	for topic, subs := range b.topics {
		for sub := range subs {
			b.remove(topic, sub)
		}
	}
	return nil
}
