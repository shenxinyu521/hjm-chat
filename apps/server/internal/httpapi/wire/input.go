// Package wire checks JSON distinctions lost when decoding into Go zero
// values. The generated protocol types and directional decoders own the DTOs.
package wire

import (
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"strings"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

const MaxBytes = 1 << 20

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
		switch k {
		case "user_id", "agent_id", "actor_id", "approval_id", "conversation_id", "addressee_id", "reply_to_message_id":
			// uuid.UUID also accepts unhyphenated and URN forms.
			var id string
			if err := jsonv2.Unmarshal(v, &id); err != nil || len(id) != 36 {
				return nil, false
			}
		}
	}
	return obj, true
}

func validObjects(raw jsontext.Value, blocks bool) bool {
	var entries []jsontext.Value
	if err := jsonv2.Unmarshal(raw, &entries); err != nil {
		return false
	}
	for _, entry := range entries {
		obj, ok := object(entry)
		if !ok {
			return false
		}
		if !blocks {
			continue
		}
		var tag string
		if err := jsonv2.Unmarshal(obj["type"], &tag); err != nil {
			return false
		}
		switch tag {
		case "markdown":
			if obj["text"] == nil {
				return false
			}
		case "thinking":
			if obj["summary"] == nil {
				return false
			}
			if steps := obj["steps"]; steps != nil {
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
		}
	}
	return true
}

func validInput(data []byte, kind string) bool {
	obj, ok := object(data)
	if !ok {
		return false
	}
	if v := obj["blocks"]; v != nil && !validObjects(v, true) {
		return false
	}
	if v := obj["members"]; v != nil && !validObjects(v, false) {
		return false
	}
	// Other required values cannot legally equal the Go zero value and
	// are checked by the service. These three explicitly allow 0 or false.
	switch kind {
	case protocol.ClientConversationSync:
		return obj["after_seq"] != nil
	case protocol.ClientConversationRead:
		return obj["read_seq"] != nil
	case protocol.ClientTypingUpdate:
		return obj["is_typing"] != nil
	}
	return true
}

func DecodeBody(data []byte, target any) bool {
	return jsonv2.Unmarshal(data, target, jsonv2.RejectUnknownMembers(true)) == nil && validInput(data, "")
}

func DecodeClient(data []byte) (protocol.Envelope, any, bool) {
	var env protocol.Envelope
	if err := jsonv2.Unmarshal(data, &env, jsonv2.RejectUnknownMembers(true)); err != nil || env.TS.IsZero() {
		return env, nil, false
	}
	if env.ReqID == "" {
		if obj, ok := object(data); !ok || obj["req_id"] != nil {
			return env, nil, false
		}
	}
	payload, err := env.DecodeClientToServer()
	if err != nil || !validInput(env.Payload, env.Type) {
		return env, nil, false
	}
	return env, payload, true
}
