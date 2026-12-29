package ws

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

type delivery struct {
	ctx  context.Context
	data []byte
}

type subscription struct {
	cancel      context.CancelFunc
	unsubscribe func()
}

func (s subscription) close() {
	// Mark this closure as intentional before closing the bus-owned channel.
	s.cancel()
	s.unsubscribe()
}

// NotifyMembershipChanged synchronously reconciles every active device for
// the affected humans after the membership transaction commits. Failure must
// disconnect the peer rather than leave a stale subscription authorized.
func (h *Client) NotifyMembershipChanged(ids ...uuid.UUID) {
	for _, p := range h.connections(ids) {
		if err := p.refresh(); err != nil {
			slog.WarnContext(p.ctx, "refresh client subscriptions", "error", err)
			p.unsubscribeAll()
			p.disconnect(resync)
		}
	}
}

func (p *connection) refresh() error {
	p.subMu.Lock()
	defer p.subMu.Unlock()
	if p.subs == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(p.ctx, 5*time.Second)
	defer cancel()
	ids, err := p.gateway.services.ConversationIDs(ctx, p.session.User.ID)
	if err != nil {
		return fmt.Errorf("list client conversations: %w", err)
	}
	wanted := map[string]bool{service.PresenceTopic: true}
	for _, id := range ids {
		wanted[service.ConversationTopic(id)] = true
	}
	for topic, sub := range p.subs {
		if !wanted[topic] {
			sub.close()
			delete(p.subs, topic)
		}
	}
	for topic := range wanted {
		if _, ok := p.subs[topic]; ok {
			continue
		}
		subCtx, stop := context.WithCancel(p.ctx)
		events, unsub, err := p.gateway.services.Subscribe(subCtx, topic)
		if err != nil {
			stop()
			return fmt.Errorf("subscribe client: %w", err)
		}
		p.subs[topic] = subscription{cancel: stop, unsubscribe: unsub}
		p.workers.Go(func() { p.forward(subCtx, events) })
	}
	return nil
}

func (p *connection) unsubscribeAll() {
	p.subMu.Lock()
	defer p.subMu.Unlock()
	for _, sub := range p.subs {
		sub.close()
	}
	p.subs = nil
}

func (p *connection) forward(ctx context.Context, events <-chan []byte) {
	for {
		select {
		case <-ctx.Done():
			return
		case data, ok := <-events:
			if ctx.Err() != nil {
				return
			}
			if !ok {
				p.disconnect(resync)
				return
			}
			select {
			case p.out <- delivery{ctx: ctx, data: data}:
			case <-ctx.Done():
				return
			default:
				p.disconnect(resync)
				return
			}
		}
	}
}
