package ws

import (
	"context"
	"time"

	"github.com/coder/websocket"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/httpapi/wire"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

type typingState struct {
	typing bool
	sent   time.Time
}

func (p *connection) handle(frame inbound) bool {
	if frame.kind != websocket.MessageText {
		return p.fail("", service.ErrInvalid)
	}
	env, payload, ok := wire.DecodeClient(frame.body)
	if !ok {
		return p.fail(env.ReqID, service.ErrInvalid)
	}
	ctx, cancel := context.WithTimeout(p.ctx, 10*time.Second)
	defer cancel()
	s := p.gateway.services
	if err := s.Auth.CheckSession(ctx, p.session); err != nil {
		p.fail(env.ReqID, err)
		return false
	}
	userID := p.session.User.ID
	switch in := payload.(type) {
	case *protocol.EmptyPayload:
		return p.reply(protocol.ClientPong, env.ReqID, protocol.EmptyPayload{})
	case *protocol.MessageSendPayload:
		msg, err := s.Messages.Send(ctx, userID, *in)
		if err != nil {
			return p.fail(env.ReqID, err)
		}
		return p.reply(protocol.ClientMessageAck, env.ReqID, protocol.MessageAckPayload{
			MessageID: msg.ID, ConversationID: msg.ConversationID, ClientMsgID: in.ClientMsgID, Seq: msg.Seq,
		})
	case *protocol.ConversationSyncPayload:
		page, err := s.Messages.List(ctx, userID, in.ConversationID, protocol.ListMessagesQuery{AfterSeq: &in.AfterSeq, Limit: &in.Limit})
		if err != nil {
			return p.fail(env.ReqID, err)
		}
		return p.reply(protocol.ClientConversationSyncResult, env.ReqID, protocol.ConversationSyncResultPayload{
			ConversationID: in.ConversationID, Messages: page.Messages, HasMore: page.HasMore,
		})
	case *protocol.ConversationReadPayload:
		if err := s.Messages.Read(ctx, userID, *in); err != nil {
			return p.fail(env.ReqID, err)
		}
	case *protocol.TypingUpdatePayload:
		// Coalesce repeats but never delay a transition to "stopped typing".
		previous := p.typing[in.ConversationID]
		if previous.typing == in.IsTyping && time.Since(previous.sent) < time.Second {
			return true
		}
		if err := s.Messages.Typing(ctx, userID, *in); err != nil {
			return p.fail(env.ReqID, err)
		}
		p.typing[in.ConversationID] = typingState{typing: in.IsTyping, sent: time.Now()}
	case *protocol.ApprovalDecidePayload:
		if _, err := s.DecideApproval(ctx, userID, *in, p.ip); err != nil {
			return p.fail(env.ReqID, err)
		}
	default:
		// No re-authentication on an established connection.
		return p.fail(env.ReqID, service.ErrInvalid)
	}
	return true
}
