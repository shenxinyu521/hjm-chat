package service_test

import (
	"errors"
	"testing"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/agent"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func TestAgentCardRecallCommitsBeforeBroadcast(t *testing.T) {
	s, pool, events, _ := setup(t, service.Hooks{})
	ctx := t.Context()
	agents := agent.NewService(pool, events)
	owner := storetest.User(t, pool, "moderator")
	bot := storetest.Agent(t, pool, owner)
	group, err := s.CreateGroup(ctx, owner, protocol.CreateGroupRequest{
		Title: "Reviews", Members: []protocol.Actor{{ActorKind: protocol.ActorKindAgent, ActorID: bot}},
	})
	if err != nil {
		t.Fatal(err)
	}
	req := protocol.ApprovalRequestPayload{ConversationID: group.ID, ClientMsgID: "approval", Title: "Review"}
	msg, err := agents.CreateApprovalMessage(ctx, bot, req)
	if err != nil || len(msg.Blocks) != 1 {
		t.Fatalf("create approval: %v", err)
	}
	card, ok := msg.Blocks[0].Value.(*protocol.ActionCardBlock)
	if !ok {
		t.Fatalf("unexpected approval block %T", msg.Blocks[0].Value)
	}
	if _, err := s.Messages.ToggleReaction(ctx, owner, group.ID, msg.ID, protocol.ToggleReactionRequest{Emoji: "👍", Active: true}); err != nil {
		t.Fatal(err)
	}
	updates, stop, err := events.Subscribe(ctx, service.ConversationTopic(group.ID))
	if err != nil {
		t.Fatal(err)
	}
	defer stop()

	// A deferred FK in this test schema forces COMMIT itself to fail after
	// the approval, message and reactions have all been changed and read back.
	if _, err := pool.Exec(ctx, `CREATE TABLE retained_reaction (
        message_id uuid, user_id uuid, emoji text,
        FOREIGN KEY (message_id,user_id,emoji) REFERENCES message_reactions(message_id,user_id,emoji)
        DEFERRABLE INITIALLY DEFERRED)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO retained_reaction
        SELECT message_id,user_id,emoji FROM message_reactions WHERE message_id=$1`, msg.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Messages.RecallMessage(ctx, owner, group.ID, msg.ID); !errors.Is(err, service.ErrInvalid) {
		t.Fatalf("expected deferred constraint failure, got %v", err)
	}
	if len(updates) != 0 {
		t.Fatal("broadcast a rolled-back recall")
	}
	var state protocol.ApprovalStatus
	if err := pool.QueryRow(ctx, "SELECT status FROM agent_approvals WHERE id=$1", card.ApprovalID).Scan(&state); err != nil || state != protocol.ApprovalStatusPending {
		t.Fatalf("approval not restored: %s %v", state, err)
	}
	page, err := s.Messages.List(ctx, owner, group.ID, protocol.ListMessagesQuery{})
	if err != nil || len(page.Messages) != 1 || page.Messages[0].Status != protocol.MessageStatusFinal ||
		len(page.Messages[0].Blocks) != 1 || len(page.Messages[0].Reactions) != 1 {
		t.Fatalf("card not restored: %+v %v", page, err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM retained_reaction WHERE message_id=$1", msg.ID); err != nil {
		t.Fatal(err)
	}
	recalled, err := s.Messages.RecallMessage(ctx, owner, group.ID, msg.ID)
	if err != nil || recalled.Status != protocol.MessageStatusRecalled || len(recalled.Blocks) != 0 ||
		len(recalled.Reactions) != 0 || len(updates) != 1 {
		t.Fatalf("committed recall: %+v %v events=%d", recalled, err, len(updates))
	}
	_, err = agents.DecideApproval(ctx, owner, card.ApprovalID, protocol.ApprovalDecisionApproved, "")
	if err == nil || service.ErrorDetail(ctx, err).Code != "approval_expired" {
		t.Fatalf("recalled card still actionable: %v", err)
	}
	if err := s.DisbandGroup(ctx, owner, group.ID); err != nil {
		t.Fatal(err)
	}
	req.ClientMsgID = "another"
	if _, err := agents.CreateApprovalMessage(ctx, bot, req); err == nil || service.ErrorDetail(ctx, err).Code != "not_a_member" {
		t.Fatalf("agent retained write access after disband: %v", err)
	}
}
