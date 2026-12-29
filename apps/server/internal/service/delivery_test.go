package service_test

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestBroadcastOrderAndSlowSubscriber(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const count = 80
	hooks := make(chan int64, count*2)
	s, pool, events, _ := setup(t, service.Hooks{MessageCreated: func(_ context.Context, m protocol.Message) { hooks <- m.Seq }})
	a, b := storetest.User(t, pool, "alice"), storetest.User(t, pool, "bobby")
	dm, err := s.Direct(ctx, a, protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: b})
	if err != nil {
		t.Fatal(err)
	}
	topic := service.ConversationTopic(dm.ID)
	slow, unsubscribe, err := events.Subscribe(ctx, topic)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubscribe()
	healthy, stop, err := events.Subscribe(ctx, topic)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	// Two senders can reuse each key. Each repeats the same operation, but
	// the bus and Agent hook must each see only the winning transaction.
	results := make(chan error, count*2)
	var wg sync.WaitGroup
	for i := range count * 2 {
		wg.Go(func() {
			user := a
			if i%2 != 0 {
				user = b
			}
			key := fmt.Sprint((i % count) / 2)
			_, err := s.Messages.Send(ctx, user, protocol.MessageSendPayload{
				ConversationID: dm.ID, ClientMsgID: key,
				Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "text", Text: key}}},
			})
			results <- err
		})
	}
	for seq := int64(1); seq <= count; seq++ {
		select {
		case raw, ok := <-healthy:
			if !ok {
				t.Fatal("healthy subscription disconnected")
			}
			var env protocol.Envelope
			if err := json.Unmarshal(raw, &env); err != nil || env.Type != protocol.ClientMessageCreated || env.TS.IsZero() {
				t.Fatalf("envelope: %s %v", raw, err)
			}
			var created protocol.MessageCreatedPayload
			if err := json.Unmarshal(env.Payload, &created); err != nil || created.Message.Seq != seq {
				t.Fatalf("want seq %d, got %s", seq, env.Payload)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatalf("committed send reported as failed: %v", err)
		}
	}
	if len(healthy) != 0 {
		t.Fatal("duplicate broadcasts")
	}
	seen := map[int64]bool{}
	for range count {
		select {
		case seq := <-hooks:
			if seen[seq] {
				t.Fatalf("duplicate hook for seq %d", seq)
			}
			seen[seq] = true
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if len(hooks) != 0 {
		t.Fatal("extra hook notification")
	}
	// The stalled subscriber gets a contiguous prefix followed by closure.
	var received int
	for {
		select {
		case _, ok := <-slow:
			if !ok {
				if received == 0 || received >= count {
					t.Fatalf("slow peer received %d events", received)
				}
				return
			}
			received++
		case <-ctx.Done():
			t.Fatal("slow subscriber was not disconnected")
		}
	}
}
