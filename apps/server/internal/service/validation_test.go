package service

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func TestHumanBlockValidation(t *testing.T) {
	// Go callers use values. The generated decoder returns pointers.
	valid := []protocol.RichBlock{
		{Value: protocol.MarkdownBlock{ID: "m", Text: ""}},
		{Value: protocol.ThinkingBlock{ID: "t", Summary: "", Steps: []string{}}},
		{Value: protocol.ToolCallBlock{ID: "call", Name: "lookup", Status: protocol.ToolCallStatusSucceeded}},
		{Value: protocol.EmbedCardBlock{ID: "e", Title: "Document"}},
	}
	check := func(blocks []protocol.RichBlock, want bool) {
		t.Helper()
		if validHumanBlocks(blocks) != want {
			t.Fatalf("unexpected value validation: %+v", blocks)
		}
		raw, err := json.Marshal(blocks)
		if err != nil {
			t.Fatal(err)
		}
		var parsed protocol.MessageBlocks
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatal(err)
		}
		if validHumanBlocks(parsed) != want {
			t.Fatalf("unexpected validation: %s", raw)
		}
	}
	check(valid, true)
	check(nil, false)
	check([]protocol.RichBlock{valid[0], valid[0]}, false)
	for _, bad := range []protocol.RichBlock{
		{Value: protocol.MarkdownBlock{Text: "missing id"}},
		{Value: protocol.ToolCallBlock{ID: "a", Name: "call", Status: "invalid"}},
		{Value: protocol.ToolCallBlock{ID: "b", Status: protocol.ToolCallStatusRunning}},
		{Value: protocol.EmbedCardBlock{ID: "e"}},
		{Value: protocol.ActionCardBlock{ID: "fake", ApprovalID: uuid.New(), Title: "Fake", RiskLevel: protocol.RiskLevelLow, Status: protocol.ApprovalStatusPending}},
	} {
		check([]protocol.RichBlock{bad}, false)
	}
}

func TestInvalidPHCAndAuthenticationInputs(t *testing.T) {
	ctx := t.Context()
	for _, bad := range []string{"", "password", "$argon2id$v=19$m=999999999,t=3,p=4$malformed$invalid",
		phcPrefix + "invalid", phcPrefix + "invalid$key", phcPrefix + strings.Repeat("A", 22) + "$short"} {
		ok, err := verifyPassword(ctx, bad, "password")
		if err != nil || ok {
			t.Fatalf("bad hash accepted: %v", err)
		}
	}
	var auth AuthService
	for _, in := range []protocol.RegisterRequest{
		{Username: new("no"), Email: "valid@example.invalid", Password: "123", DisplayName: "short"},
		{Username: new("valid"), Email: "not-an-address", Password: "123", DisplayName: "missing email"},
		{Username: new("valid"), Email: "me@local", Password: "123", DisplayName: "missing suffix"},
		{Username: new("valid"), Email: "me@example.c", Password: "123", DisplayName: "short suffix"},
		{Username: new("valid"), Email: "me..tag@example.com", Password: "123", DisplayName: "invalid local part"},
		{Username: new("valid"), Email: "valid@example.invalid", Password: "123", DisplayName: " "},
		{Username: new("valid"), Email: "valid@example.invalid", Password: "123", DisplayName: "valid", InviteCode: new("")},
	} {
		if _, err := auth.Register(ctx, in); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid registration: %v", err)
		}
	}
	if _, err := auth.Refresh(ctx, protocol.RefreshRequest{}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := auth.Logout(ctx, protocol.LogoutRequest{}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := auth.CheckSession(ctx, Session{ExpiresAt: time.Now().Add(-time.Second)}); !errors.Is(err, ErrUnauthorized) {
		t.Fatal(err)
	}
}

func TestInvalidIMAndAdminInputs(t *testing.T) {
	s := &Services{Messages: &MessageService{}}
	ctx := t.Context()
	id := uuid.New()
	invalid := func(err error) {
		t.Helper()
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("want invalid request, got %v", err)
		}
	}
	_, err := s.RequestFriend(ctx, id, id)
	invalid(err)
	_, err = s.Direct(ctx, id, protocol.Actor{ActorKind: "system", ActorID: id})
	invalid(err)
	_, err = s.CreateGroup(ctx, id, protocol.CreateGroupRequest{Title: "empty"})
	invalid(err)
	_, err = s.AddMembers(ctx, id, id, []protocol.Actor{{ActorKind: protocol.ActorKindHuman}})
	invalid(err)
	invalid(s.RemoveMember(ctx, id, id, protocol.Actor{}))
	_, err = s.UpdateAgentPolicy(ctx, id, id, id, "all")
	invalid(err)
	_, err = s.Messages.Send(ctx, id, protocol.MessageSendPayload{ConversationID: id})
	invalid(err)
	invalid(s.Messages.Read(ctx, id, protocol.ConversationReadPayload{ConversationID: id, ReadSeq: MaxSequence + 1}))
	invalid(s.Messages.Typing(ctx, id, protocol.TypingUpdatePayload{}))
	_, err = s.DecideApproval(ctx, id, protocol.ApprovalDecidePayload{ApprovalID: id, Decision: "invalid"}, "")
	invalid(err)
	actor := AdminActor{ID: id}
	_, err = s.AdminInvites(ctx, actor, protocol.AdminListInvitesQuery{Offset: new(int64(-1))})
	invalid(err)
	_, err = s.AdminAgents(ctx, actor, protocol.AdminListAgentsQuery{Status: new(protocol.AgentStatus("bad"))})
	invalid(err)
	_, err = s.AuditLogs(ctx, actor, protocol.AdminListAuditLogsQuery{Action: new(" ")})
	invalid(err)
	_, err = s.SetUserStatus(ctx, actor, id, "not_a_status")
	invalid(err)
	_, err = s.CreateInvite(ctx, actor, protocol.CreateInviteRequest{MaxUses: new(int64(1 << 31))})
	invalid(err)
	_, err = s.UpdateSettings(ctx, actor, protocol.UpdateSettingsRequest{})
	invalid(err)
}
