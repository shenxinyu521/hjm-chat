package agent

import (
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

const maxFrameBytes = 1 << 20

func clientError(ctx context.Context, err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "22021", "22P05", "22003", "54000":
			return errInvalid
		}
	}
	slog.ErrorContext(ctx, "Agent operation failed", "error", err)
	return failure(http.StatusInternalServerError, "internal_error", "Agent operation failed")
}

func encodeFrame(kind, reqID string, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal %s payload: %w", kind, err)
	}
	frame, err := json.Marshal(protocol.Envelope{Type: kind, TS: time.Now().UTC(), ReqID: reqID, Payload: raw})
	if err != nil {
		return nil, fmt.Errorf("marshal %s envelope: %w", kind, err)
	}
	return frame, nil
}

func convTopic(id uuid.UUID) string { return "conv:" + id.String() }

func (s *Service) publish(ctx context.Context, topic, kind string, payload any) {
	// Delivery is best-effort after commit. A slow subscriber may already
	// have received the event, so never retry or turn a commit into a failure.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	data, err := encodeFrame(kind, "", payload)
	if err == nil {
		err = s.events.Publish(ctx, topic, data)
	}
	if err != nil {
		slog.WarnContext(ctx, "Agent broadcast failed", "event", kind, "topic", topic, "error", err)
	}
}

// The generated direction decoder checks types, union tags and unknown
// fields. Go zero values alone cannot distinguish missing fields from "" or
// null. Check those wire-level distinctions without inspecting private JSON.
type fields map[string]jsontext.Value

func object(data []byte) (fields, bool) {
	var obj fields
	if err := jsonv2.Unmarshal(data, &obj); err != nil || obj == nil {
		return nil, false
	}
	for k, v := range obj {
		if v.Kind() == jsontext.KindNull || k != strings.ToLower(k) {
			return nil, false
		}
	}
	return obj, true
}

func validWireBlock(raw jsontext.Value) bool {
	b, ok := object(raw)
	if !ok {
		return false
	}
	var tag string
	if err := jsonv2.Unmarshal(b["type"], &tag); err != nil {
		return false
	}
	switch tag {
	case "markdown":
		return b["text"] != nil
	case "thinking":
		if steps := b["steps"]; steps != nil {
			var parts []jsontext.Value
			if err := jsonv2.Unmarshal(steps, &parts); err != nil {
				return false
			}
			for _, part := range parts {
				if part.Kind() != jsontext.KindString {
					return false
				}
			}
		}
		return b["summary"] != nil
	case "tool_call", "embed_card":
		return true
	}
	return false
}

func validWireFields(obj fields) bool {
	if raw := obj["capabilities"]; raw != nil {
		caps, ok := object(raw)
		if !ok {
			return false
		}
		if cmds := caps["commands"]; cmds != nil {
			var commands []jsontext.Value
			if err := jsonv2.Unmarshal(cmds, &commands); err != nil {
				return false
			}
			for _, raw := range commands {
				cmd, ok := object(raw)
				if !ok || cmd["description"] == nil {
					return false
				}
			}
		}
	}
	if raw := obj["blocks"]; raw != nil {
		var blocks []jsontext.Value
		if err := jsonv2.Unmarshal(raw, &blocks); err != nil {
			return false
		}
		for _, b := range blocks {
			if !validWireBlock(b) {
				return false
			}
		}
	}
	if raw := obj["block"]; raw != nil && !validWireBlock(raw) {
		return false
	}
	for _, key := range []string{"conversation_id", "reply_to_message_id"} {
		if raw := obj[key]; raw != nil {
			var value string
			if err := jsonv2.Unmarshal(raw, &value); err != nil || len(value) != 36 {
				return false
			}
		}
	}
	return true
}

func decodeFrame(data []byte) (protocol.Envelope, any, error) {
	var env protocol.Envelope
	if err := jsonv2.Unmarshal(data, &env, jsonv2.RejectUnknownMembers(true)); err != nil || env.TS.IsZero() {
		return protocol.Envelope{}, nil, errInvalid
	}
	if env.ReqID == "" {
		if obj, ok := object(data); !ok || obj["req_id"] != nil {
			return protocol.Envelope{}, nil, errInvalid
		}
	}
	p, err := env.DecodeAgentToServer()
	if err != nil {
		return env, nil, errInvalid
	}
	obj, ok := object(env.Payload)
	if !ok || !validWireFields(obj) ||
		env.Type == protocol.AgentHello && obj["capabilities"] == nil ||
		env.Type == protocol.AgentStreamEnd && obj["plain_text"] == nil {
		return env, nil, errInvalid
	}
	return env, p, nil
}
