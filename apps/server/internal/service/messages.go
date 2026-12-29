package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/bus"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

const PresenceTopic = "presence"

func ConversationTopic(id uuid.UUID) string { return "conv:" + id.String() }

func EncodeFrame(kind, reqID string, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal %s payload: %w", kind, err)
	}
	data, err := json.Marshal(protocol.Envelope{Type: kind, ReqID: reqID, TS: time.Now().UTC(), Payload: raw})
	if err != nil {
		return nil, fmt.Errorf("marshal %s envelope: %w", kind, err)
	}
	return data, nil
}

// Publishing is best effort, after commit. ErrSlowConsumer already delivered
// to healthy peers. Retrying here would duplicate events and Agent work.
func publish(ctx context.Context, events bus.EventBus, topic, kind string, payload any) {
	ctx, cancel := afterCommit(ctx)
	defer cancel()
	data, err := EncodeFrame(kind, "", payload)
	if err == nil {
		err = events.Publish(ctx, topic, data)
	}
	if err != nil {
		slog.WarnContext(ctx, "publish IM event", "topic", topic, "type", kind, "error", err)
	}
}

func (s *Services) Subscribe(ctx context.Context, topic string) (<-chan []byte, func(), error) {
	return s.events.Subscribe(ctx, topic)
}

func (s *Services) Presence(ctx context.Context, userID uuid.UUID, online bool) {
	publish(ctx, s.events, PresenceTopic, protocol.ClientPresenceUpdated, protocol.PresenceUpdatedPayload{
		ActorKind: protocol.ActorKindHuman, ActorID: userID, Online: online,
	})
}

type MessageService struct {
	store     *store.Store
	events    bus.EventBus
	onCreated MessageCreatedHook
	// Keep local post-commit broadcasts ordered without keeping an unbounded
	// per-conversation map. Sequence allocation is exclusively in PostgreSQL.
	dispatch [256]sync.Mutex
}

func (m *MessageService) Send(ctx context.Context, userID uuid.UUID, in protocol.MessageSendPayload) (protocol.Message, error) {
	if in.ConversationID == uuid.Nil || strings.TrimSpace(in.ClientMsgID) == "" ||
		in.ReplyToMessageID != nil && *in.ReplyToMessageID == uuid.Nil || !validHumanBlocks(in.Blocks) {
		return protocol.Message{}, ErrInvalid
	}
	lock := &m.dispatch[in.ConversationID[0]]
	lock.Lock()
	defer lock.Unlock()
	result, err := m.store.SendMessage(ctx, userID, in)
	if err != nil {
		return protocol.Message{}, err
	}
	if result.Created {
		publish(ctx, m.events, ConversationTopic(in.ConversationID), protocol.ClientMessageCreated,
			protocol.MessageCreatedPayload{Message: result.Message})
		if m.onCreated != nil {
			go func() {
				hookCtx, cancel := afterCommit(ctx)
				defer cancel()
				m.onCreated(hookCtx, result.Message)
			}()
		}
	}
	return result.Message, nil
}

func (m *MessageService) update(ctx context.Context, id, messageID uuid.UUID, change func() (protocol.Message, error)) (protocol.Message, error) {
	if id == uuid.Nil || messageID == uuid.Nil {
		return protocol.Message{}, ErrInvalid
	}
	lock := &m.dispatch[id[0]]
	lock.Lock()
	defer lock.Unlock()
	msg, err := change()
	if err != nil {
		return protocol.Message{}, err
	}
	publish(ctx, m.events, ConversationTopic(id), protocol.ClientMessageUpdated, protocol.MessageUpdatedPayload{Message: msg})
	return msg, nil
}

func (m *MessageService) EditMessage(ctx context.Context, userID, id, messageID uuid.UUID, in protocol.EditMessageRequest) (protocol.Message, error) {
	if !validHumanBlocks(in.Blocks) {
		return protocol.Message{}, ErrInvalid
	}
	return m.update(ctx, id, messageID, func() (protocol.Message, error) {
		return m.store.EditMessage(ctx, userID, id, messageID, in)
	})
}

func (m *MessageService) RecallMessage(ctx context.Context, userID, id, messageID uuid.UUID) (protocol.Message, error) {
	return m.update(ctx, id, messageID, func() (protocol.Message, error) {
		return m.store.RecallMessage(ctx, userID, id, messageID)
	})
}

func (m *MessageService) ToggleReaction(ctx context.Context, userID, id, messageID uuid.UUID, in protocol.ToggleReactionRequest) (protocol.Message, error) {
	in.Emoji = strings.TrimSpace(in.Emoji)
	if in.Emoji == "" || utf8.RuneCountInString(in.Emoji) > 16 {
		return protocol.Message{}, ErrInvalid
	}
	return m.update(ctx, id, messageID, func() (protocol.Message, error) {
		return m.store.ToggleReaction(ctx, userID, id, messageID, in)
	})
}

func validHumanBlocks(blocks []protocol.RichBlock) bool {
	if len(blocks) == 0 {
		return false
	}
	ids := make(map[string]bool, len(blocks))
	for _, block := range blocks {
		var id string
		switch b := block.Value.(type) {
		case *protocol.MarkdownBlock:
			if b == nil {
				return false
			}
			id = b.ID
		case protocol.MarkdownBlock:
			id = b.ID
		case *protocol.ThinkingBlock:
			if b == nil {
				return false
			}
			id = b.ID
		case protocol.ThinkingBlock:
			id = b.ID
		case *protocol.ToolCallBlock:
			if b == nil || !validTool(*b) {
				return false
			}
			id = b.ID
		case protocol.ToolCallBlock:
			if !validTool(b) {
				return false
			}
			id = b.ID
		case *protocol.EmbedCardBlock:
			if b == nil || b.Title == "" {
				return false
			}
			id = b.ID
		case protocol.EmbedCardBlock:
			if b.Title == "" {
				return false
			}
			id = b.ID
		case *protocol.ImageBlock:
			if b == nil || !validImage(*b) {
				return false
			}
			id = b.ID
		case protocol.ImageBlock:
			if !validImage(b) {
				return false
			}
			id = b.ID
		case *protocol.FileBlock:
			if b == nil || !validFile(*b) {
				return false
			}
			id = b.ID
		case protocol.FileBlock:
			if !validFile(b) {
				return false
			}
			id = b.ID
		default:
			// Only a persisted Agent approval may introduce an action card.
			return false
		}
		if id == "" || ids[id] {
			return false
		}
		ids[id] = true
	}
	return true
}

func validMedia(id uuid.UUID, url, name, mime string, size int64) bool {
	return id != uuid.Nil && url != "" && name != "" && mime != "" && size > 0 && size <= MaxSequence
}

func validFile(b protocol.FileBlock) bool {
	return validMedia(b.AttachmentID, b.URL, b.Filename, b.MIMEType, b.SizeBytes)
}

func validImage(b protocol.ImageBlock) bool {
	return validMedia(b.AttachmentID, b.URL, b.Filename, b.MIMEType, b.SizeBytes) &&
		(b.Width == nil || *b.Width > 0 && *b.Width <= math.MaxInt32) &&
		(b.Height == nil || *b.Height > 0 && *b.Height <= math.MaxInt32)
}

func validTool(b protocol.ToolCallBlock) bool {
	switch b.Status {
	case protocol.ToolCallStatusPending, protocol.ToolCallStatusRunning, protocol.ToolCallStatusSucceeded, protocol.ToolCallStatusFailed:
		return b.Name != ""
	}
	return false
}

func (m *MessageService) List(ctx context.Context, userID, id uuid.UUID, q protocol.ListMessagesQuery) (protocol.ListMessagesResponse, error) {
	if id == uuid.Nil || !validPage(q.Limit, q.AfterSeq) || q.BeforeSeq != nil && (*q.BeforeSeq < 1 || *q.BeforeSeq > MaxSequence) {
		return protocol.ListMessagesResponse{}, ErrInvalid
	}
	return m.store.ListMessages(ctx, userID, id, q)
}

func (m *MessageService) Read(ctx context.Context, userID uuid.UUID, in protocol.ConversationReadPayload) error {
	if in.ConversationID == uuid.Nil || in.ReadSeq < 0 || in.ReadSeq > MaxSequence {
		return ErrInvalid
	}
	lock := &m.dispatch[in.ConversationID[0]]
	lock.Lock()
	defer lock.Unlock()
	seq, err := m.store.MarkRead(ctx, userID, in.ConversationID, in.ReadSeq)
	if err != nil {
		return err
	}
	publish(ctx, m.events, ConversationTopic(in.ConversationID), protocol.ClientConversationReadUpdated,
		protocol.ConversationReadUpdatedPayload{ConversationID: in.ConversationID, ActorKind: protocol.ActorKindHuman, ActorID: userID, ReadSeq: seq})
	return nil
}

func (m *MessageService) Typing(ctx context.Context, userID uuid.UUID, in protocol.TypingUpdatePayload) error {
	if in.ConversationID == uuid.Nil {
		return ErrInvalid
	}
	if err := m.store.CheckMember(ctx, in.ConversationID, userID); err != nil {
		return err
	}
	publish(ctx, m.events, ConversationTopic(in.ConversationID), protocol.ClientTypingUpdated,
		protocol.TypingUpdatedPayload{ConversationID: in.ConversationID, ActorKind: protocol.ActorKindHuman, ActorID: userID, IsTyping: in.IsTyping})
	return nil
}
