package wire

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func TestFrozenClientInputs(t *testing.T) {
	data, err := os.ReadFile("../../../../../contracts/examples/wire.json")
	if err != nil {
		t.Fatal(err)
	}
	var examples map[string][]json.RawMessage
	if err := json.Unmarshal(data, &examples); err != nil {
		t.Fatal(err)
	}
	if len(examples["ClientToServer"]) != 7 {
		t.Fatal("incomplete fixture")
	}
	for _, raw := range examples["ClientToServer"] {
		if _, _, ok := DecodeClient(raw); !ok {
			t.Fatalf("valid frame rejected: %s", raw)
		}
	}
	for _, raw := range examples["ServerToClient"] {
		if _, _, ok := DecodeClient(raw); ok {
			t.Fatalf("accepted server frame: %s", raw)
		}
	}
}

func TestMissingNullAndZeroFields(t *testing.T) {
	const id = "2d4ba590-10af-44b7-b969-8673eee0b12f"
	for _, tc := range []struct {
		kind, payload string
		ok            bool
	}{
		{"ping", `{}`, true},
		{"ping", `null`, false},
		{"ping", `{"extra":true}`, false},
		{"typing.update", `{"conversation_id":"%s","is_typing":false}`, true},
		{"typing.update", `{"conversation_id":"%s","is_typing":null}`, false},
		{"typing.update", `{"conversation_id":"%s"}`, false},
		{"conversation.read", `{"conversation_id":"%s","read_seq":0}`, true},
		{"conversation.read", `{"conversation_id":"%s"}`, false},
		{"conversation.sync", `{"conversation_id":"%s","after_seq":0,"limit":1}`, true},
		{"conversation.sync", `{"conversation_id":"%s","limit":1}`, false},
		{"message.send", `{"conversation_id":"%s","client_msg_id":"m","blocks":[{"id":"b","type":"markdown","text":""}]}`, true},
		{"message.send", `{"conversation_id":"%s","client_msg_id":"m","blocks":[{"id":"b","type":"markdown"}]}`, false},
		{"message.send", `{"conversation_id":"%s","client_msg_id":"m","blocks":[{"id":"b","type":"thinking","summary":"","steps":[null]}]}`, false},
	} {
		payload := tc.payload
		if tc.kind != "ping" {
			payload = fmt.Sprintf(tc.payload, id)
		}
		raw := fmt.Sprintf(`{"type":%q,"ts":"2026-01-01T00:00:00Z","payload":%s}`, tc.kind, payload)
		if _, _, ok := DecodeClient([]byte(raw)); ok != tc.ok {
			t.Fatalf("valid=%t for %s", ok, raw)
		}
	}
	for _, raw := range []string{
		`{"type":"ping","payload":{}}`,
		`{"type":"ping","ts":"2026-01-01T00:00:00Z","payload":{},"req_id":""}`,
		`{"type":"ping","ts":"2026-01-01T00:00:00Z","payload":{},"req_id":null}`,
		`{"type":"ping","ts":"2026-01-01T00:00:00Z","payload":{},"extra":1}`,
		`{"type":"ping","ts":"2026-01-01T00:00:00Z","payload":{},"payload":{}}`,
	} {
		if _, _, ok := DecodeClient([]byte(raw)); ok {
			t.Fatalf("accepted %s", raw)
		}
	}
	if DecodeBody([]byte(`{"user_id":"2d4ba59010af44b7b9698673eee0b12f"}`), new(protocol.CreateDMRequest)) {
		t.Fatal("accepted unhyphenated UUID")
	}
}
