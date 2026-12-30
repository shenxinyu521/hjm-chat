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
	if len(blocks) != 7 {
		t.Fatal("missing block examples")
	}
	seen := make(map[reflect.Type]bool)
	for _, data := range blocks {
		var block RichBlock
		if err := json.Unmarshal(data, &block); err != nil {
			t.Fatal(err)
		}
		seen[reflect.TypeOf(block.Value)] = true
		result, err := json.Marshal(block)
		if err != nil {
			t.Fatal(err)
		}
		assertJSON(t, result, data)
	}
	if len(seen) != len(blocks) || !seen[reflect.TypeFor[*ImageBlock]()] || !seen[reflect.TypeFor[*FileBlock]()] {
		t.Fatalf("missing typed block variants: %v", seen)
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
	for _, bad := range []string{
		`{"type":"unknown"}`, `{"type":"markdown","id":"m","extra":0}`, `null`,
		`{"type":"image","attachment_id":"invalid"}`,
		`{"type":"image","width":"wide"}`,
		`{"type":"file","size_bytes":1.5}`,
		`{"type":"file","width":100}`,
	} {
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
		{"ServerToClient", 15, Envelope.DecodeServerToClient},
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
				switch envelope.Type {
				case ClientMessageUpdated:
					msg := payload.(*MessageUpdatedPayload).Message
					if msg.EditedAt == nil || msg.ReplyPreview == nil || len(msg.Reactions) != 1 {
						t.Fatal("missing message update fields")
					}
				case ClientConversationUpdated:
					conv := payload.(*ConversationUpdatedPayload).Conversation
					if conv.Announcement == nil || conv.GroupNo == nil || *conv.GroupNo != "10000001" || len(conv.Members) != 1 || conv.Members[0].IsMuted == nil {
						t.Fatal("missing conversation update fields")
					}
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
		{Type: ClientMessageUpdated, Payload: json.RawMessage(`{"message":{}}`)},
		{Type: ClientConversationUpdated, Payload: json.RawMessage(`{"conversation":{}}`)},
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

func TestIMRESTContracts(t *testing.T) {
	for _, tc := range []struct {
		dto        any
		valid, bad string
	}{
		{new(UpdateProfileRequest), `{"bio":"","avatar_url":""}`, `{"role":"owner"}`},
		{new(AssignUserChatNoRequest), `{"chat_no":"888888"}`, `{"chat_no":888888}`},
		{new(RegisterRequest), `{"email":"a@example.com","password":"pw","display_name":"Alice"}`, `{"email":"a@example.com","password":"pw","display_name":"Alice","chat_no":"100001"}`},
		{new(ChangePasswordRequest), `{"current_password":"old","new_password":"new"}`, `{"new_password":123}`},
		{new(ListSessionsResponse), `{"sessions":[{"id":"00000000-0000-4000-8000-000000000001","device_name":"Mac",
            "expires_at":"2026-12-30T14:50:00Z","created_at":"2026-12-29T14:50:00Z","is_current":false}]}`,
			`{"sessions":[{"token_hash":"private"}]}`},
		{new(RevokeSessionParams), `{"id":"00000000-0000-4000-8000-000000000001"}`, `{"id":"bad"}`},
		{new(UpdateFriendRemarkRequest), `{"remark":""}`, `{"remark":true}`},
		{new(UpdateConversationRequest), `{"announcement":""}`, `{"disbanded_at":"2026-12-29T14:50:00Z"}`},
		{new(UpdateMemberRoleRequest), `{"role":"admin"}`, `{"role":false}`},
		{new(TransferOwnerRequest), `{"new_owner_id":"00000000-0000-4000-8000-000000000001"}`, `{"new_owner_id":"bad"}`},
		{new(UpdateConversationPreferencesRequest), `{"is_pinned":false,"is_muted":true,"hide":false}`,
			`{"hidden_before_seq":0}`},
		{new(EditMessageRequest), `{"blocks":[{"type":"markdown","id":"m","text":"edited"}],"plain_text":""}`,
			`{"blocks":[{"type":"file","storage_key":"private"}]}`},
		{new(ToggleReactionRequest), `{"emoji":"👍","active":false}`, `{"emoji":"👍","active":1}`},
		{new(AttachmentResponse), `{"attachment":{"id":"00000000-0000-4000-8000-000000000007",
            "uploader_id":"00000000-0000-4000-8000-000000000001","conversation_id":null,"kind":"file",
            "filename":"notes.txt","mime_type":"text/plain","size_bytes":1,"width":null,"height":null,
            "url":"/api/v1/attachments/00000000-0000-4000-8000-000000000007","created_at":"2026-12-29T14:50:00Z"}}`,
			`{"attachment":{"storage_key":"private"}}`},
		{new(DownloadAttachmentQuery), `{"exp":1800000000,"sig":"example","download":false}`, `{"download":1}`},
		{new(SearchMessagesQuery), `{"q":"周会","conversation_id":"00000000-0000-4000-8000-000000000001","limit":20,"offset":0}`, `{"q":123}`},
		{new(SearchMessagesResponse), `{"hits":[{"message_id":"00000000-0000-4000-8000-000000000003","conversation_id":"00000000-0000-4000-8000-000000000002","seq":1,"sender_kind":"human","sender_id":"00000000-0000-4000-8000-000000000001","plain_text":"周会纪要","created_at":"2026-12-29T14:50:00Z"}],"total":1,"has_more":false}`, `{"hits":[{"extra":1}],"total":1,"has_more":false}`},
	} {
		t.Run(reflect.TypeOf(tc.dto).Elem().Name(), func(t *testing.T) {
			if err := decodeStrict([]byte(tc.valid), tc.dto); err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(tc.dto)
			if err != nil {
				t.Fatal(err)
			}
			assertJSON(t, encoded, []byte(tc.valid))
			if err := decodeStrict([]byte(tc.bad), tc.dto); err == nil {
				t.Fatalf("accepted %s", tc.bad)
			}
		})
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
