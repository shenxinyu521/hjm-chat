package httpapi

import (
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
)

func socketEvent[T any](t *testing.T, c *websocket.Conn, kind string) T {
	t.Helper()
	frame, err := readSocket(t, c)
	if err != nil || frame.Type != kind {
		t.Fatalf("waiting for %s, got %s: %s %v", kind, frame.Type, frame.Payload, err)
	}
	payload, err := frame.DecodeServerToClient()
	event, ok := payload.(*T)
	if err != nil || !ok {
		t.Fatalf("decode %s: %T %v", kind, payload, err)
	}
	return *event
}

func sendSocket(t *testing.T, c *websocket.Conn, kind string, payload any) {
	t.Helper()
	frame, err := service.EncodeFrame(kind, "check", payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(t.Context(), websocket.MessageText, frame); err != nil {
		t.Fatal(err)
	}
}

func directChat(a apiTest, from, to protocol.AuthResponse) protocol.Conversation {
	a.t.Helper()
	var response protocol.ConversationResponse
	a.call("POST", "/conversations/dm", from.AccessToken, protocol.CreateDMRequest{UserID: to.User.ID}, 200, &response)
	if response.Conversation.GroupNo != nil || response.Conversation.Kind != protocol.ConversationKindDM {
		a.t.Fatalf("invalid DM: %+v", response.Conversation)
	}
	return response.Conversation
}

func textRequest(text string) protocol.SendMessageRequest {
	return protocol.SendMessageRequest{ClientMsgID: uuid.NewString(), Blocks: []protocol.RichBlock{{Value: protocol.MarkdownBlock{ID: "md", Text: text}}}}
}

func TestPrivateRemarksFriendRemovalAndDMBlock(t *testing.T) {
	api := newAPI(t, nil)
	alice, bob := api.register("alice"), api.register("bobby")
	a, b := alice.AccessToken, bob.AccessToken
	alicePath, bobPath := "/friends/"+alice.User.ID.String(), "/friends/"+bob.User.ID.String()
	api.call("PATCH", "/users/me", a, protocol.UpdateProfileRequest{Bio: new("Alice bio")}, 200, nil)
	remark := func(token, path, value string, want int) {
		t.Helper()
		api.call("PATCH", path+"/remark", token, protocol.UpdateFriendRemarkRequest{Remark: value}, want, nil)
	}
	checkList := func(token, path string, expected int) []protocol.PublicUser {
		t.Helper()
		var out protocol.ListFriendsResponse
		api.call("GET", path, token, nil, 200, &out)
		if out.Friends == nil || len(out.Friends) != expected {
			t.Fatalf("%s count: %+v", path, out.Friends)
		}
		return out.Friends
	}
	befriend := func() {
		t.Helper()
		var req protocol.FriendshipResponse
		api.call("POST", "/friends/requests", a, protocol.CreateFriendRequest{AddresseeID: bob.User.ID}, 201, &req)
		remark(a, bobPath, "pending", 404)
		api.call("POST", "/friends/requests/"+req.Friendship.ID.String()+"/accept", b, nil, 200, &req)
	}
	befriend()
	long := strings.Repeat("名", 64)
	remark(a, bobPath, long, 200)
	remark(b, alicePath, "私人备注", 200)
	remark(a, bobPath, long+"字", 400)
	api.call("PATCH", bobPath+"/remark", a, map[string]string{}, 400, nil)
	for _, tc := range []struct {
		token, want string
		peer        protocol.User
	}{{a, long, bob.User}, {b, "私人备注", alice.User}} {
		friend := checkList(tc.token, "/friends", 1)[0]
		if friend.ID != tc.peer.ID || friend.Remark == nil || *friend.Remark != tc.want || friend.Bio == nil || friend.ChatNo != tc.peer.ChatNo {
			t.Fatalf("wrong private projection: %+v", friend)
		}
	}
	remark(a, bobPath, "", 200)
	if *checkList(a, "/friends", 1)[0].Remark != "" || *checkList(b, "/friends", 1)[0].Remark != "私人备注" {
		t.Fatal("remark clearing changed the other side")
	}
	api.call("DELETE", bobPath, a, nil, 200, &protocol.AckResponse{})
	api.call("DELETE", alicePath, b, nil, 404, nil)
	checkList(a, "/friends", 0)
	checkList(b, "/friends", 0)
	befriend()
	remark(a, bobPath, "A", 200)
	remark(b, alicePath, "B", 200)
	dm := directChat(api, alice, bob)
	messages := "/conversations/" + dm.ID.String() + "/messages"
	api.call("POST", messages, a, textRequest("before"), 200, nil)
	api.call("POST", alicePath+"/block", a, nil, 400, nil)
	api.call("POST", "/friends/"+uuid.NewString()+"/block", b, nil, 404, nil)
	// The original addressee now becomes the blocker.
	for range 2 {
		api.call("POST", alicePath+"/block", b, nil, 200, &protocol.AckResponse{})
	}
	checkList(a, "/friends", 0)
	checkList(b, "/friends", 0)
	checkList(a, "/friends/blocked", 0)
	blocked := checkList(b, "/friends/blocked", 1)[0]
	if blocked.ID != alice.User.ID || blocked.Bio == nil || *blocked.Bio != "Alice bio" || blocked.Remark != nil || blocked.ChatNo != alice.User.ChatNo {
		t.Fatalf("wrong block list: %+v", blocked)
	}
	var cleared bool
	if err := api.pool.QueryRow(t.Context(), `SELECT requester_remark='' AND addressee_remark='' FROM friendships
        WHERE requester_id=$1 AND addressee_id=$2 AND status='blocked'`, bob.User.ID, alice.User.ID).Scan(&cleared); err != nil || !cleared {
		t.Fatalf("block did not clear both remarks: %v", err)
	}
	api.call("POST", bobPath+"/block", a, nil, 409, nil)
	api.call("DELETE", bobPath+"/block", a, nil, 404, nil)
	api.call("DELETE", alicePath, b, nil, 404, nil)
	api.call("POST", "/friends/requests", a, protocol.CreateFriendRequest{AddresseeID: bob.User.ID}, 409, nil)
	remark(b, alicePath, "blocked", 404)
	api.wantError("POST", "/conversations/dm", a, protocol.CreateDMRequest{UserID: bob.User.ID}, 403, "blocked")
	for _, token := range []string{a, b} {
		api.wantError("POST", messages, token, textRequest("denied"), 403, "blocked")
	}
	socket := api.socket(alice)
	msg := textRequest("retry")
	sendSocket(t, socket, protocol.ClientMessageSend, protocol.MessageSendPayload{ConversationID: dm.ID, ClientMsgID: msg.ClientMsgID, Blocks: msg.Blocks})
	if detail := socketEvent[protocol.ErrorDetail](t, socket, protocol.ClientError); detail.Code != "blocked" {
		t.Fatalf("WS block: %+v", detail)
	}
	api.call("DELETE", alicePath+"/block", b, nil, 200, &protocol.AckResponse{})
	api.call("DELETE", alicePath+"/block", b, nil, 404, nil)
	checkList(b, "/friends/blocked", 0)
	checkList(b, "/friends", 0)
	var sent protocol.MessageResponse
	api.call("POST", messages, a, msg, 200, &sent)
	if sent.Message.Seq != 2 || socketEvent[protocol.MessageCreatedPayload](t, socket, protocol.ClientMessageCreated).Message.ID != sent.Message.ID {
		t.Fatalf("post-unblock sequence: %+v", sent.Message)
	}
}
