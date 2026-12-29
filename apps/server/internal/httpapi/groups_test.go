package httpapi

import (
	"reflect"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store/storetest"
)

func actorOf(u protocol.AuthResponse) protocol.Actor {
	return protocol.Actor{ActorKind: protocol.ActorKindHuman, ActorID: u.User.ID}
}

func (a apiTest) group(owner protocol.AuthResponse, actors ...protocol.Actor) protocol.Conversation {
	a.t.Helper()
	var out protocol.ConversationResponse
	a.call("POST", "/conversations/group", owner.AccessToken, protocol.CreateGroupRequest{Title: "Team", Members: actors}, 201, &out)
	group := out.Conversation
	if group.Kind != protocol.ConversationKindGroup || group.GroupNo == nil || len(*group.GroupNo) != 8 ||
		store.IsReservedVanityNo(*group.GroupNo) || group.Announcement == nil || group.DisbandedAt != nil {
		a.t.Fatalf("group identity: %+v", group)
	}
	return group
}

func (a apiTest) chats(token string) []protocol.Conversation {
	a.t.Helper()
	var out protocol.ListConversationsResponse
	a.call("GET", "/conversations", token, nil, 200, &out)
	return out.Conversations
}

func humanMember(t *testing.T, c protocol.Conversation, u protocol.AuthResponse) protocol.ConversationMember {
	t.Helper()
	for _, member := range c.Members {
		if member.ActorID == u.User.ID && member.ActorKind == protocol.ActorKindHuman {
			return member
		}
	}
	t.Fatalf("missing %s in group %s", u.User.Username, c.ID)
	return protocol.ConversationMember{}
}

func groupEvent(t *testing.T, conn *websocket.Conn, group protocol.Conversation) protocol.Conversation {
	t.Helper()
	c := socketEvent[protocol.ConversationUpdatedPayload](t, conn, protocol.ClientConversationUpdated).Conversation
	if c.ID != group.ID || c.GroupNo == nil || *c.GroupNo != *group.GroupNo {
		t.Fatalf("wrong broadcast: %+v", c)
	}
	return c
}

func TestGroupGovernanceAndSubscriptions(t *testing.T) {
	api := newAPI(t, nil)
	owner, member, guest, other := api.register("owner"), api.register("member"), api.register("guest"), api.register("other")
	a, b, g := owner.AccessToken, member.AccessToken, guest.AccessToken
	agent := protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: storetest.Agent(t, api.pool, owner.User.ID)}
	observer := api.socket(member)
	group := api.group(owner, actorOf(member), actorOf(guest), agent)
	if !reflect.DeepEqual(groupEvent(t, observer, group), group) {
		t.Fatal("creation event differs from HTTP")
	}
	path := "/conversations/" + group.ID.String()
	patch := protocol.UpdateConversationRequest{Title: new(" 小组 "), Announcement: new("欢迎"), AvatarURL: new("https://example.invalid/logo")}
	api.call("PATCH", path, b, patch, 403, nil)
	api.call("PATCH", path, other.AccessToken, patch, 403, nil)
	for _, in := range []protocol.UpdateConversationRequest{{}, {Title: new("  ")}, {Title: new(strings.Repeat("组", 101))}, {Announcement: new(strings.Repeat("组", 1001))}, {AvatarURL: new("file:///tmp/a")}} {
		api.call("PATCH", path, a, in, 400, nil)
	}
	var result protocol.ConversationResponse
	api.call("PATCH", path, a, patch, 200, &result)
	edited := groupEvent(t, observer, group)
	if !reflect.DeepEqual(edited, result.Conversation) || edited.Title != "小组" || edited.Announcement == nil || *edited.Announcement != "欢迎" || edited.AvatarURL != *patch.AvatarURL {
		t.Fatalf("wrong update: %+v", edited)
	}
	rolePath := func(id uuid.UUID) string { return path + "/members/" + id.String() + "/role" }
	admin := protocol.UpdateMemberRoleRequest{Role: "admin"}
	api.call("PATCH", rolePath(member.User.ID), b, admin, 403, nil)
	api.call("PATCH", rolePath(owner.User.ID), a, admin, 403, nil)
	api.call("PATCH", rolePath(agent.ActorID), a, admin, 404, nil)
	api.call("PATCH", rolePath(member.User.ID), a, protocol.UpdateMemberRoleRequest{Role: "owner"}, 400, nil)
	for _, role := range []string{"admin", "member", "admin"} {
		var updated protocol.MemberResponse
		api.call("PATCH", rolePath(member.User.ID), a, protocol.UpdateMemberRoleRequest{Role: role}, 200, &updated)
		observed := humanMember(t, groupEvent(t, observer, group), member)
		if updated.Member.Role != protocol.Role(role) || !reflect.DeepEqual(observed, updated.Member) {
			t.Fatalf("role mismatch: %+v", observed)
		}
	}
	api.call("PATCH", rolePath(guest.User.ID), b, admin, 403, nil)
	api.call("PATCH", path, b, protocol.UpdateConversationRequest{Announcement: new("")}, 200, &result)
	if got := groupEvent(t, observer, group); got.Announcement == nil || *got.Announcement != "" || got.Title != "小组" {
		t.Fatal("patch lost other fields")
	}
	api.call("POST", path+"/leave", a, nil, 409, nil)
	api.call("DELETE", path+"/members/human/"+owner.User.ID.String(), a, nil, 409, nil)
	api.call("DELETE", path, b, nil, 403, nil)
	transfer := path + "/transfer-owner"
	toMember := protocol.TransferOwnerRequest{NewOwnerID: member.User.ID}
	api.call("POST", transfer, b, protocol.TransferOwnerRequest{NewOwnerID: guest.User.ID}, 403, nil)
	api.call("POST", transfer, a, protocol.TransferOwnerRequest{NewOwnerID: owner.User.ID}, 400, nil)
	api.call("POST", transfer, a, protocol.TransferOwnerRequest{NewOwnerID: agent.ActorID}, 404, nil)
	api.call("POST", transfer, a, protocol.TransferOwnerRequest{NewOwnerID: other.User.ID}, 404, nil)
	api.call("POST", transfer, a, toMember, 200, &result)
	transferred := groupEvent(t, observer, group)
	if !reflect.DeepEqual(transferred, result.Conversation) || humanMember(t, transferred, owner).Role != protocol.RoleAdmin ||
		humanMember(t, transferred, member).Role != protocol.RoleOwner {
		t.Fatalf("incorrect transfer: %+v", transferred)
	}
	api.call("POST", path+"/leave", b, nil, 409, nil)
	api.call("DELETE", path, a, nil, 403, nil)
	departed := api.socket(guest)
	api.call("POST", path+"/leave", g, nil, 200, &protocol.AckResponse{})
	if got := groupEvent(t, observer, group); len(got.Members) != 3 {
		t.Fatalf("members after leave: %+v", got)
	}
	api.call("GET", path+"/messages", g, nil, 403, nil)
	api.call("POST", path+"/messages", g, textRequest("left"), 403, nil)
	api.call("POST", path+"/messages", b, textRequest("still here"), 200, nil)
	created := socketEvent[protocol.MessageCreatedPayload](t, observer, protocol.ClientMessageCreated)
	// An unsubscribed peer must see neither the removal snapshot nor later sends.
	sendSocket(t, departed, protocol.ClientPing, protocol.EmptyPayload{})
	socketEvent[protocol.EmptyPayload](t, departed, protocol.ClientPong)
	api.call("POST", path+"/leave", a, nil, 200, nil)
	if got := groupEvent(t, observer, group); len(got.Members) != 2 {
		t.Fatalf("admin leave: %+v", got)
	}
	api.call("DELETE", path, b, nil, 200, &protocol.AckResponse{})
	if got := groupEvent(t, observer, group); got.DisbandedAt == nil || len(got.Members) != 1 {
		t.Fatalf("disband event: %+v", got)
	}
	chats := api.chats(b)
	if len(chats) != 1 || chats[0].DisbandedAt == nil || chats[0].GroupNo == nil || *chats[0].GroupNo != *group.GroupNo {
		t.Fatalf("disbanded group: %+v", chats)
	}
	api.wantError("POST", path+"/messages", b, textRequest("disbanded"), 409, "conversation_disbanded")
	api.wantError("PATCH", path, b, patch, 409, "conversation_disbanded")
	api.wantError("POST", path+"/messages", g, textRequest("left"), 403, "forbidden")
	api.wantError("PATCH", path, other.AccessToken, patch, 403, "forbidden")
	api.call("POST", path+"/members", b, protocol.AddMembersRequest{Members: []protocol.Actor{actorOf(guest)}}, 409, nil)
	target := path + "/messages/" + created.Message.ID.String()
	api.wantError("POST", target+"/recall", g, nil, 403, "forbidden")
	api.call("PATCH", target, b, protocol.EditMessageRequest{Blocks: textRequest("changed").Blocks}, 409, nil)
	api.call("POST", target+"/recall", b, nil, 409, nil)
	api.call("PUT", target+"/reactions", b, protocol.ToggleReactionRequest{Emoji: "x", Active: true}, 409, nil)
	api.call("DELETE", path, b, nil, 409, nil)
	var page protocol.ListMessagesResponse
	api.call("GET", path+"/messages", b, nil, 200, &page)
	if len(page.Messages) != 1 || page.Messages[0].PlainText != "still here" {
		t.Fatal("disband changed history")
	}
}

func TestPreferencesVisibilityAndLastHuman(t *testing.T) {
	api := newAPI(t, nil)
	alice, bob, other := api.register("alice"), api.register("bobby"), api.register("guest")
	a, b := alice.AccessToken, bob.AccessToken
	group := api.group(alice, actorOf(bob))
	path := "/conversations/" + group.ID.String()
	api.call("POST", path+"/messages", b, textRequest("first"), 200, nil)
	agent := protocol.Actor{ActorKind: protocol.ActorKindAgent, ActorID: storetest.Agent(t, api.pool, alice.User.ID)}
	second := api.group(alice, agent)
	if *second.GroupNo == *group.GroupNo {
		t.Fatal("duplicate group number")
	}
	dm := directChat(api, alice, bob)
	dmPath := "/conversations/" + dm.ID.String()
	api.call("PATCH", dmPath, a, protocol.UpdateConversationRequest{Title: new("not a group")}, 403, nil)
	api.call("POST", dmPath+"/leave", a, nil, 403, nil)
	api.call("DELETE", dmPath, a, nil, 403, nil)
	api.call("PATCH", dmPath+"/preferences", a, protocol.UpdateConversationPreferencesRequest{IsMuted: new(true)}, 200, nil)
	if chats := api.chats(a); len(chats) != 3 || chats[0].ID != dm.ID || chats[0].GroupNo != nil {
		t.Fatalf("recent order: %+v", chats)
	}
	preferences := path + "/preferences"
	pin := protocol.UpdateConversationPreferencesRequest{IsPinned: new(true), IsMuted: new(true)}
	api.call("PATCH", preferences, other.AccessToken, pin, 403, nil)
	api.call("PATCH", preferences, b, map[string]any{}, 400, nil)
	var pinned protocol.MemberResponse
	api.call("PATCH", preferences, a, pin, 200, &pinned)
	m := pinned.Member
	if m.ActorID != alice.User.ID || m.IsPinned == nil || !*m.IsPinned || m.PinnedAt == nil || m.IsMuted == nil || !*m.IsMuted {
		t.Fatalf("preference result: %+v", m)
	}
	chats := api.chats(a)
	if len(chats) != 3 || chats[0].ID != group.ID || !reflect.DeepEqual(humanMember(t, chats[0], alice), m) {
		t.Fatalf("pinned group not first: %+v", chats)
	}
	if chats := api.chats(b); len(chats) != 2 || chats[0].ID != dm.ID {
		t.Fatal("pin leaked into peer ordering")
	}
	api.call("PATCH", preferences, a, protocol.UpdateConversationPreferencesRequest{Hide: new(true)}, 200, nil)
	if chats := api.chats(a); len(chats) != 2 || chats[0].ID != dm.ID || chats[1].ID != second.ID {
		t.Fatalf("hidden chat visible: %+v", chats)
	}
	if chats := api.chats(b); len(chats) != 2 {
		t.Fatal("peer's chat hidden")
	}
	// Reconnecting while hidden must still subscribe to the next message.
	conn := api.socket(alice)
	api.call("POST", path+"/messages", b, textRequest("back"), 200, nil)
	if got := socketEvent[protocol.MessageCreatedPayload](t, conn, protocol.ClientMessageCreated); got.Message.Seq != 2 {
		t.Fatal("hidden chat lost subscription")
	}
	if chats := api.chats(a); len(chats) != 3 || chats[0].ID != group.ID || chats[0].LastSeq != 2 {
		t.Fatal("new message did not restore pinned chat")
	}
	var unpinned protocol.MemberResponse
	api.call("PATCH", preferences, a, protocol.UpdateConversationPreferencesRequest{IsPinned: new(false)}, 200, &unpinned)
	m = unpinned.Member
	if m.IsPinned == nil || *m.IsPinned || m.PinnedAt != nil || m.IsMuted == nil || !*m.IsMuted {
		t.Fatalf("unpin lost mute: %+v", m)
	}
	if got := groupEvent(t, conn, group); !reflect.DeepEqual(humanMember(t, got, alice), m) {
		t.Fatal("unexpected preferences event")
	}
	api.call("POST", "/conversations/"+second.ID.String()+"/leave", a, nil, 200, nil)
	var closed bool
	if err := api.pool.QueryRow(t.Context(), `SELECT disbanded_at IS NOT NULL AND NOT EXISTS
        (SELECT FROM conversation_members WHERE conversation_id=$1 AND actor_kind='human') FROM conversations WHERE id=$1`, second.ID).Scan(&closed); err != nil || !closed {
		t.Fatalf("last human did not disband: %v", err)
	}
}
