package protocol

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
)

func wireExamples(t *testing.T) map[string][]json.RawMessage {
	t.Helper()
	data, err := os.ReadFile("../../../../contracts/examples/wire.json")
	if err != nil {
		t.Fatal(err)
	}
	var result map[string][]json.RawMessage
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func assertJSON(t *testing.T, actual, expected []byte) {
	t.Helper()
	var got, want any
	if err := json.Unmarshal(actual, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(expected, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("JSON mismatch:\n got %s\nwant %s", actual, expected)
	}
}

func TestRichBlocks(t *testing.T) {
	blocks := wireExamples(t)["blocks"]
	if len(blocks) != 5 {
		t.Fatal("missing block examples")
	}
	for _, data := range blocks {
		var block RichBlock
		if err := json.Unmarshal(data, &block); err != nil {
			t.Fatal(err)
		}
		result, err := json.Marshal(block)
		if err != nil {
			t.Fatal(err)
		}
		assertJSON(t, result, data)
	}
	// Zero values in required and present optional fields must survive.
	collapsed := false
	data, err := json.Marshal(MessageBlocks{
		{Value: MarkdownBlock{ID: "m", Text: ""}},
		{Value: ThinkingBlock{ID: "t", Summary: "", Steps: []string{}, Collapsed: &collapsed}},
	})
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, data, []byte(`[{"type":"markdown","id":"m","text":""},
        {"type":"thinking","id":"t","summary":"","collapsed":false,"steps":[]}]`))
	for _, bad := range []string{`{"type":"unknown"}`, `{"type":"markdown","id":"m","extra":0}`, `null`} {
		if err := json.Unmarshal([]byte(bad), new(RichBlock)); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestEnvelopeAndTypedPayloads(t *testing.T) {
	examples := wireExamples(t)
	for _, direction := range []struct {
		name   string
		count  int
		decode func(Envelope) (any, error)
	}{
		{"ClientToServer", 7, Envelope.DecodeClientToServer},
		{"ServerToClient", 13, Envelope.DecodeServerToClient},
		{"AgentToServer", 8, Envelope.DecodeAgentToServer},
		{"ServerToAgent", 6, Envelope.DecodeServerToAgent},
	} {
		t.Run(direction.name, func(t *testing.T) {
			seen := make(map[string]bool)
			for _, raw := range examples[direction.name] {
				var envelope Envelope
				if err := json.Unmarshal(raw, &envelope); err != nil {
					t.Fatal(err)
				}
				seen[envelope.Type] = true
				payload, err := direction.decode(envelope)
				if err != nil {
					t.Fatal(err)
				}
				// Re-encode the typed payload, not the original RawMessage.
				envelope.Payload, err = json.Marshal(payload)
				if err != nil {
					t.Fatal(err)
				}
				encoded, err := json.Marshal(envelope)
				if err != nil {
					t.Fatal(err)
				}
				assertJSON(t, encoded, raw)
			}
			if len(seen) != direction.count {
				t.Fatalf("missing frame types: %v", seen)
			}
		})
	}
	for _, e := range []Envelope{
		{Type: ClientPong, Payload: json.RawMessage("{}")},
		{Type: ClientPing, Payload: json.RawMessage(`{"extra":true}`)},
		{Type: ClientPing, Payload: json.RawMessage("null")},
		{Type: ClientPing, Payload: json.RawMessage("{}{}")},
		{Type: ClientConversationSync, Payload: json.RawMessage(`{"conversation_id":"invalid"}`)},
	} {
		if _, err := e.DecodeClientToServer(); err == nil {
			t.Fatalf("accepted %+v", e)
		}
	}
}

func TestAPIErrorAndWriters(t *testing.T) {
	recorder := httptest.NewRecorder()
	err := WriteError(recorder, http.StatusBadRequest, "invalid", "Invalid request", map[string]any{"field": "title"})
	if err != nil {
		t.Fatal(err)
	}
	if recorder.Code != 400 || !strings.HasPrefix(recorder.Header().Get("Content-Type"), "application/json") {
		t.Fatal("wrong HTTP metadata")
	}
	body := recorder.Body.Bytes()
	assertJSON(t, body, []byte(`{"error":{"code":"invalid","message":"Invalid request","details":{"field":"title"}}}`))
	var parsed APIError
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Error.Code != "invalid" || parsed.Error.Details["field"] != "title" {
		t.Fatal(parsed)
	}
	result, err := json.Marshal(parsed)
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, result, body)
	if err := WriteJSON(httptest.NewRecorder(), 200, make(chan int)); err == nil {
		t.Fatal("encoding failure hidden")
	}
	if err := WriteJSON(failedWriter{httptest.NewRecorder()}, 200, struct{}{}); !errors.Is(err, errWrite) {
		t.Fatalf("write error hidden: %v", err)
	}
}

var errWrite = errors.New("write failed")

type failedWriter struct{ http.ResponseWriter }

func (failedWriter) Write([]byte) (int, error) { return 0, errWrite }
