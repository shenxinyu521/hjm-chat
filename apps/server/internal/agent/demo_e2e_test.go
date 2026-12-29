//go:build hap_e2e

package agent

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

// Run after the TS workspace build. The Node subprocess uses its native
// WebSocket and an isolated environment, never user credentials.
func TestDemoAgentsWithNode(t *testing.T) {
	for _, scenario := range []struct{ program, mode, prompt, result string }{
		{"ops-approval-agent", "approved", "@demo 重载", "已模拟重载"},
		{"ops-approval-agent", "rejected", "@demo 重启", "未执行变更"},
		{"llm-adapter-agent", "offline", "@demo 中文与 Unicode 🌐", "本地回显 · @demo 中文与 Unicode 🌐"},
		{"llm-adapter-agent", "sse", "@demo 测试模型", "本地模型响应"},
	} {
		t.Run(scenario.program+"/"+scenario.mode, func(t *testing.T) {
			f := setup(t)
			a := f.create("demo")
			conv := f.group(a.Agent.ID)
			events := f.subscribe(convTopic(conv))
			presence := f.subscribe("presence")

			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			script := filepath.Join("..", "..", "..", "..", "examples", "demo-agents", "dist", scenario.program+".js")
			cmd := exec.CommandContext(ctx, "node", script)
			cmd.Env = []string{"HJM_WS_URL=ws" + strings.TrimPrefix(f.server.URL, "http") + "/ws/agent", "HJM_AGENT_TOKEN=" + a.Token}
			if scenario.mode == "sse" {
				cmd.Env = append(cmd.Env, modelEnvironment(t, scenario.prompt)...)
			}
			must(t, cmd.Start())
			done := make(chan error, 1)
			go func() { done <- cmd.Wait(); close(done) }()
			defer func() { cancel(); <-done }()
			if !event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated).Online {
				t.Fatal("Node Agent did not connect")
			}
			human := queryOne[protocol.Message](f, `WITH seq AS (
                UPDATE conversations SET last_seq=last_seq+1, last_message_at=NOW() WHERE id=$1 RETURNING last_seq)
                INSERT INTO messages (conversation_id,seq,sender_kind,sender_id,client_msg_id,blocks,plain_text)
                SELECT $1,last_seq,'human',$2,$3,$4,$5 FROM seq RETURNING to_jsonb(messages)`,
				conv, f.owner, uuid.NewString(), markdown(scenario.prompt), scenario.prompt)
			f.gw.DispatchMessage(ctx, human)
			start := event[protocol.MessageStreamStartPayload](t, events, protocol.ClientMessageStreamStart)
			if start.Seq != 2 || start.SenderID != a.Agent.ID {
				t.Fatal("unexpected Node stream start")
			}
			var text strings.Builder
			upserts := 0
		reading:
			for {
				select {
				case data := <-events:
					env := fromJSON[protocol.Envelope](t, data)
					payload, err := env.DecodeServerToClient()
					must(t, err)
					switch v := payload.(type) {
					case *protocol.MessageStreamDeltaPayload:
						switch d := v.Value.(type) {
						case *protocol.MessageStreamUpsertBlock:
							upserts++
						case *protocol.MessageStreamAppendMarkdown:
							text.WriteString(d.Delta)
						}
					case *protocol.MessageStreamEndPayload:
						if v.MessageID != start.MessageID || v.Status != protocol.StreamStatusFinal || v.PlainText != text.String() || text.Len() == 0 {
							t.Fatal("Node stream and persisted end disagree")
						}
						break reading
					default:
						t.Fatalf("unexpected event during stream: %s", env.Type)
					}
				case <-ctx.Done():
					t.Fatal("timeout awaiting Node stream")
				}
			}
			if scenario.program == "llm-adapter-agent" {
				if text.String() != scenario.result {
					t.Fatal("incorrect adapter response")
				}
			} else {
				if upserts != 2 {
					t.Fatalf("expected two structured blocks, got %d", upserts)
				}
				msg := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
				id := actionCard(t, msg).ApprovalID
				_, err := f.gw.DecideApproval(ctx, f.owner, id, protocol.ApprovalDecision(scenario.mode), "127.0.0.1")
				must(t, err)
				event[protocol.ApprovalUpdatedPayload](t, events, protocol.ClientApprovalUpdated)
				result := event[protocol.MessageCreatedPayload](t, events, protocol.ClientMessageCreated).Message
				if result.Seq != 4 || result.SenderKind != protocol.SenderKindAgent ||
					!strings.Contains(result.PlainText, scenario.result) || valueOr(result.ReplyToMessageID, uuid.Nil) != human.ID {
					t.Fatal("Node approval callback was not routed to the original message")
				}
			}
			f.gw.KickAgent(a.Agent.ID, "test_complete")
			if event[protocol.PresenceUpdatedPayload](t, presence, protocol.ClientPresenceUpdated).Online {
				t.Fatal("Agent did not go offline")
			}
			select {
			case err := <-done:
				must(t, err)
			case <-time.After(5 * time.Second):
				t.Fatal("Node did not stop after kick")
			}
		})
	}
}

func modelEnvironment(t *testing.T, prompt string) []string {
	t.Helper()
	key := uuid.NewString()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model    string
			Stream   bool
			Messages []struct{ Role, Content string }
		}
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" ||
			r.Header.Get("Authorization") != "Bearer "+key || decoder.Decode(&body) != nil ||
			body.Model != "local-fixture" || !body.Stream || len(body.Messages) != 1 ||
			body.Messages[0].Role != "user" || body.Messages[0].Content != prompt {
			t.Error("unexpected model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, part := range []string{
			"data: {\"choices\":[{\"delta\":{\"content\":\"本地模型\"}}]}\r\n\r\n",
			"data: {\"choices\":[{\"delta\":{\"content\":\"响应\"}}]}\n\n",
			"data: [DONE]\n\n",
		} {
			if _, err := io.WriteString(w, part); err != nil {
				t.Errorf("write SSE data: %v", err)
				return
			}
			w.(http.Flusher).Flush()
		}
	}))
	t.Cleanup(upstream.Close)
	return []string{"OPENAI_API_BASE=" + upstream.URL + "/v1", "OPENAI_API_KEY=" + key, "OPENAI_MODEL=local-fixture"}
}
