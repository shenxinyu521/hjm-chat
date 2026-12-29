package bus

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func subscribe(t *testing.T, b EventBus, ctx context.Context, topic string) (<-chan []byte, func()) {
	t.Helper()
	events, cancel, err := b.Subscribe(ctx, topic)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cancel)
	return events, cancel
}

func receive(t *testing.T, events <-chan []byte, open bool) []byte {
	t.Helper()
	select {
	case msg, ok := <-events:
		if ok != open {
			t.Fatalf("channel open=%v, want %v", ok, open)
		}
		return msg
	case <-time.After(2 * time.Second):
		t.Fatal("event or channel close did not arrive")
		return nil
	}
}

func TestFanOutIsolatedCopiesAndTopics(t *testing.T) {
	b := NewMemoryBus()
	a, unsubscribe := subscribe(t, b, t.Context(), "room")
	other, _ := subscribe(t, b, t.Context(), "other")
	second, _ := subscribe(t, b, t.Context(), "room")
	data := []byte("hello")
	if err := b.Publish(t.Context(), "room", data); err != nil {
		t.Fatal(err)
	}
	data[0] = 'x'
	first := receive(t, a, true)
	if string(first) != "hello" {
		t.Fatal("payload aliases the producer")
	}
	first[0] = 'y'
	if string(receive(t, second, true)) != "hello" {
		t.Fatal("payload aliases a peer")
	}
	select {
	case <-other:
		t.Fatal("cross-topic delivery")
	default:
	}
	unsubscribe()
	unsubscribe()
	receive(t, a, false)
	if err := b.Publish(t.Context(), "room", data); err != nil {
		t.Fatal(err)
	}
	if string(receive(t, second, true)) != "xello" {
		t.Fatal("lost remaining subscriber")
	}
}

func TestCancellationAndClose(t *testing.T) {
	b := NewMemoryBus()
	ctx, cancel := context.WithCancel(t.Context())
	events, _ := subscribe(t, b, ctx, "topic")
	cancel()
	receive(t, events, false)
	if _, _, err := b.Subscribe(ctx, "topic"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err := b.Publish(ctx, "topic", nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, _, err := b.Subscribe(t.Context(), ""); !errors.Is(err, ErrTopic) {
		t.Fatal(err)
	}
	if err := b.Publish(t.Context(), "", nil); !errors.Is(err, ErrTopic) {
		t.Fatal(err)
	}
	live, unsubscribe := subscribe(t, b, t.Context(), "another")
	for range 2 {
		if err := b.Close(); err != nil {
			t.Fatal(err)
		}
	}
	unsubscribe()
	receive(t, live, false)
	if err := b.Publish(t.Context(), "topic", nil); !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
	if _, _, err := b.Subscribe(t.Context(), "topic"); !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.topics) != 0 {
		t.Fatal("close retained subscriptions")
	}
}

func TestSlowSubscriberCannotBlockOthers(t *testing.T) {
	b := NewMemoryBus()
	slow, _ := subscribe(t, b, t.Context(), "room")
	fast, _ := subscribe(t, b, t.Context(), "room")
	for i := range cap(slow) {
		if err := b.Publish(t.Context(), "room", []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		if receive(t, fast, true)[0] != byte(i) {
			t.Fatal("out-of-order delivery")
		}
	}
	done := make(chan error, 1)
	go func() { done <- b.Publish(t.Context(), "room", []byte("last")) }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrSlowConsumer) {
			t.Fatalf("overflow notification: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("blocked on full subscriber")
	}
	if string(receive(t, fast, true)) != "last" {
		t.Fatal("fast subscriber starved")
	}
	for range cap(slow) {
		receive(t, slow, true)
	}
	receive(t, slow, false)
}

func TestConcurrentPublishSubscribeCancelAndClose(t *testing.T) {
	b := NewMemoryBus()
	ctx := t.Context()
	var group sync.WaitGroup
	ready := make(chan struct{}, 32)
	start := make(chan struct{})
	for i := range cap(ready) {
		group.Go(func() {
			subctx, cancel := context.WithCancel(ctx)
			defer cancel()
			events, unsubscribe, err := b.Subscribe(subctx, "room")
			ready <- struct{}{}
			if err != nil {
				t.Error(err)
				return
			}
			<-start
			for j := range 100 {
				err := b.Publish(ctx, "room", []byte{byte(i), byte(j)})
				if err != nil && !errors.Is(err, ErrSlowConsumer) && !errors.Is(err, ErrClosed) {
					t.Error(err)
				}
				if j == i {
					cancel()
				}
				if j == 50 {
					unsubscribe()
				}
				if j%10 == 0 {
					_, stop, err := b.Subscribe(ctx, "test")
					if err == nil {
						stop()
					} else if !errors.Is(err, ErrClosed) {
						t.Error(err)
					}
				}
				if i == 0 && j == 60 {
					if err := b.Close(); err != nil {
						t.Error(err)
					}
				}
			}
			unsubscribe()
			for range events {
			}
		})
	}
	for range cap(ready) {
		<-ready
	}
	close(start)
	group.Wait()
	if err := b.Close(); err != nil {
		t.Fatal(err)
	}
}
