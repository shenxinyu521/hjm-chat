package httpapi

import (
	"reflect"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func updatedMessage(t *testing.T, c *websocket.Conn, want protocol.Message) {
	t.Helper()
	got := socketEvent[protocol.MessageUpdatedPayload](t, c, protocol.ClientMessageUpdated).Message
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("message.updated differs from response: %+v vs %+v", got, want)
	}
}

func TestMessageUpdatesRepliesAndSync(t *testing.T) {
	api := newAPI(t, nil)
	author, peer, outsider := api.register("sender"), api.register("reader"), api.register("outsider")
	a, b := author.AccessToken, peer.AccessToken
	dm := directChat(api, author, peer)
	messages := "/conversations/" + dm.ID.String() + "/messages"
	observer := api.socket(peer)
	first := textRequest("original")
	var sent protocol.MessageResponse
	api.call("POST", messages, a, first, 200, &sent)
	created := socketEvent[protocol.MessageCreatedPayload](t, observer, protocol.ClientMessageCreated)
	if !reflect.DeepEqual(sent.Message, created.Message) || created.Message.ReplyPreview != nil {
		t.Fatal("bad initial message")
	}
	initial := sent.Message
	target := messages + "/" + initial.ID.String()
	reply := textRequest("reply")
	reply.ReplyToMessageID = &initial.ID
	var replied protocol.MessageResponse
	api.call("POST", messages, b, reply, 200, &replied)
	preview := replied.Message.ReplyPreview
	if preview == nil || preview.ID != initial.ID || preview.Seq != 1 || preview.SenderID == nil || *preview.SenderID != author.User.ID ||
		preview.SenderKind != protocol.SenderKindHuman || preview.PlainText != "original" || preview.Status != protocol.MessageStatusFinal {
		t.Fatalf("bad reply preview: %+v", preview)
	}
	if got := socketEvent[protocol.MessageCreatedPayload](t, observer, protocol.ClientMessageCreated); !reflect.DeepEqual(got.Message, replied.Message) {
		t.Fatalf("missing WS reply preview: %+v", got)
	}
	edit := protocol.EditMessageRequest{Blocks: textRequest("edited").Blocks}
	api.call("PATCH", target, b, edit, 403, nil)
	api.call("PATCH", target, outsider.AccessToken, edit, 403, nil)
	api.call("PATCH", target, a, protocol.EditMessageRequest{}, 400, nil)
	api.call("PATCH", target, a, protocol.EditMessageRequest{Blocks: []protocol.RichBlock{{Value: protocol.ActionCardBlock{ID: "fake", ApprovalID: uuid.New()}}}}, 400, nil)
	api.call("PATCH", messages+"/"+uuid.NewString(), a, edit, 404, nil)
	api.call("PATCH", messages+"/invalid", a, edit, 400, nil)
	api.call("PATCH", target, a, edit, 200, &sent)
	if sent.Message.EditedAt == nil || !sent.Message.EditedAt.Equal(sent.Message.UpdatedAt) || sent.Message.PlainText != "edited" ||
		sent.Message.Seq != 1 || sent.Message.ID != initial.ID || !sent.Message.CreatedAt.Equal(initial.CreatedAt) {
		t.Fatalf("bad edit: %+v", sent.Message)
	}
	updatedMessage(t, observer, sent.Message)
	react := target + "/reactions"
	api.call("PUT", react, a, map[string]string{"emoji": "👍"}, 400, nil)
	for _, emoji := range []string{"", "   ", strings.Repeat("😀", 17)} {
		api.call("PUT", react, a, protocol.ToggleReactionRequest{Emoji: emoji, Active: true}, 400, nil)
	}
	api.call("PUT", react, outsider.AccessToken, protocol.ToggleReactionRequest{Emoji: "👍", Active: true}, 403, nil)
	toggle := func(token, emoji string, active bool) []protocol.ReactionGroup {
		t.Helper()
		var result protocol.MessageResponse
		api.call("PUT", react, token, protocol.ToggleReactionRequest{Emoji: emoji, Active: active}, 200, &result)
		if result.Message.EditedAt == nil || result.Message.Reactions == nil {
			t.Fatalf("incomplete reaction snapshot: %+v", result.Message)
		}
		updatedMessage(t, observer, result.Message)
		return result.Message.Reactions
	}
	for range 2 {
		groups := toggle(a, " 👍 ", true)
		if len(groups) != 1 || groups[0].Emoji != "👍" || groups[0].Count != 1 || !reflect.DeepEqual(groups[0].UserIDs, []uuid.UUID{author.User.ID}) {
			t.Fatalf("non-idempotent addition: %+v", groups)
		}
	}
	toggle(b, "A", true)
	groups := toggle(b, "👍", true)
	if len(groups) != 2 || groups[0].Emoji != "👍" || groups[0].Count != 2 || !reflect.DeepEqual(groups[0].UserIDs, []uuid.UUID{author.User.ID, peer.User.ID}) ||
		groups[1].Emoji != "A" || groups[1].Count != 1 {
		t.Fatalf("reaction grouping/order: %+v", groups)
	}
	var retried protocol.MessageResponse
	api.call("POST", messages, a, first, 200, &retried)
	if retried.Message.ID != initial.ID || retried.Message.PlainText != "edited" || retried.Message.EditedAt == nil || !reflect.DeepEqual(groups, retried.Message.Reactions) {
		t.Fatalf("retry did not return current state: %+v", retried)
	}
	var page protocol.ListMessagesResponse
	api.call("GET", messages+"?limit=10", b, nil, 200, &page)
	if len(page.Messages) != 2 || !reflect.DeepEqual(page.Messages[0], retried.Message) ||
		page.Messages[1].ReplyPreview == nil || page.Messages[1].ReplyPreview.PlainText != "edited" {
		t.Fatalf("stale history: %+v", page)
	}
	for range 2 {
		groups = toggle(b, "👍", false)
		if len(groups) != 2 || groups[0].Count != 1 || !reflect.DeepEqual(groups[0].UserIDs, []uuid.UUID{author.User.ID}) {
			t.Fatalf("private removal: %+v", groups)
		}
	}
	groups = toggle(b, "A", false)
	if len(groups) != 1 || groups[0].Emoji != "👍" {
		t.Fatalf("empty kind retained: %+v", groups)
	}
	api.call("POST", target+"/recall", b, nil, 403, nil)
	api.call("POST", target+"/recall", outsider.AccessToken, nil, 403, nil)
	var recalled protocol.MessageResponse
	api.call("POST", target+"/recall", a, nil, 200, &recalled)
	updatedMessage(t, observer, recalled.Message)
	m := recalled.Message
	if m.RecalledAt == nil || !m.RecalledAt.Equal(m.UpdatedAt) || m.Status != protocol.MessageStatusRecalled || m.Blocks == nil || len(m.Blocks) != 0 ||
		m.PlainText != "" || len(m.Reactions) != 0 || m.EditedAt == nil {
		t.Fatalf("recall not cleared: %+v", m)
	}
	var count int
	if err := api.pool.QueryRow(t.Context(), "SELECT count(*) FROM message_reactions WHERE message_id=$1", m.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("remaining reactions: %d %v", count, err)
	}
	api.call("POST", target+"/recall", a, nil, 409, nil)
	api.call("PATCH", target, a, edit, 409, nil)
	api.call("PUT", react, b, protocol.ToggleReactionRequest{Emoji: "🙂", Active: true}, 409, nil)
	sendSocket(t, observer, protocol.ClientConversationSync, protocol.ConversationSyncPayload{ConversationID: dm.ID, AfterSeq: 0, Limit: 10})
	synced := socketEvent[protocol.ConversationSyncResultPayload](t, observer, protocol.ClientConversationSyncResult)
	if len(synced.Messages) != 2 || !reflect.DeepEqual(m, synced.Messages[0]) || synced.Messages[1].ReplyPreview == nil ||
		synced.Messages[1].ReplyPreview.Status != protocol.MessageStatusRecalled || synced.Messages[1].ReplyPreview.PlainText != "" {
		t.Fatalf("sync leaked stale text: %+v", synced)
	}
}

func TestRecallWindowAndGroupModeration(t *testing.T) {
	api := newAPI(t, nil)
	owner, admin, member := api.register("owner"), api.register("moderator"), api.register("writer")
	group := api.group(owner, actorOf(member), actorOf(admin))
	path := "/conversations/" + group.ID.String()
	api.call("PATCH", path+"/members/"+admin.User.ID.String()+"/role", owner.AccessToken, protocol.UpdateMemberRoleRequest{Role: "admin"}, 200, nil)
	var sent protocol.MessageResponse
	for _, moderator := range []protocol.AuthResponse{admin, owner} {
		api.call("POST", path+"/messages", member.AccessToken, textRequest("old"), 200, &sent)
		msgPath := path + "/messages/" + sent.Message.ID.String()
		api.call("PUT", msgPath+"/reactions", admin.AccessToken, protocol.ToggleReactionRequest{Emoji: "❤️", Active: true}, 200, nil)
		if _, err := api.pool.Exec(t.Context(), `UPDATE messages SET created_at=now()-interval '121 seconds' WHERE id=$1`, sent.Message.ID); err != nil {
			t.Fatal(err)
		}
		api.wantError("POST", msgPath+"/recall", member.AccessToken, nil, 409, "recall_window_expired")
		api.call("PATCH", msgPath, moderator.AccessToken, protocol.EditMessageRequest{Blocks: textRequest("moderator edit").Blocks}, 403, nil)
		var recalled protocol.MessageResponse
		api.call("POST", msgPath+"/recall", moderator.AccessToken, nil, 200, &recalled)
		if recalled.Message.Status != protocol.MessageStatusRecalled || recalled.Message.RecalledAt == nil ||
			len(recalled.Message.Reactions) != 0 || recalled.Message.PlainText != "" || len(recalled.Message.Blocks) != 0 {
			t.Fatalf("moderator recall: %+v", recalled)
		}
	}
	// A DM creator's owner role never grants moderation privileges.
	dm := directChat(api, owner, member)
	dmPath := "/conversations/" + dm.ID.String() + "/messages"
	api.call("POST", dmPath, owner.AccessToken, textRequest("old direct"), 200, &sent)
	if _, err := api.pool.Exec(t.Context(), `UPDATE messages SET created_at=now()-interval '3 minutes' WHERE id=$1`, sent.Message.ID); err != nil {
		t.Fatal(err)
	}
	api.wantError("POST", dmPath+"/"+sent.Message.ID.String()+"/recall", owner.AccessToken, nil, 409, "recall_window_expired")
	api.call("POST", path+"/messages/"+sent.Message.ID.String()+"/recall", owner.AccessToken, nil, 404, nil)
	api.call("POST", dmPath, member.AccessToken, textRequest("peer"), 200, &sent)
	api.call("POST", dmPath+"/"+sent.Message.ID.String()+"/recall", owner.AccessToken, nil, 403, nil)
}

func TestImageAndFilePreviews(t *testing.T) {
	api := newAPI(t, nil)
	alice, bob := api.register("alice"), api.register("bobby")
	dm := directChat(api, alice, bob)
	path := "/conversations/" + dm.ID.String() + "/messages"
	imageID, fileID := uuid.New(), uuid.New()
	image := protocol.ImageBlock{ID: "image", AttachmentID: imageID, URL: "/api/v1/attachments/" + imageID.String(), Filename: "地图.png", MIMEType: "image/png", SizeBytes: 240, Width: new(int64(20))}
	file := protocol.FileBlock{ID: "file", AttachmentID: fileID, URL: "/api/v1/attachments/" + fileID.String(), Filename: "说明.pdf", MIMEType: "application/pdf", SizeBytes: 800}
	req := textRequest("附件")
	req.Blocks = append(req.Blocks, protocol.RichBlock{Value: image}, protocol.RichBlock{Value: file})
	var sent protocol.MessageResponse
	api.call("POST", path, alice.AccessToken, req, 200, &sent)
	if sent.Message.PlainText != "附件\n[图片] 地图.png\n[文件] 说明.pdf" {
		t.Fatalf("attachment preview: %q", sent.Message.PlainText)
	}
	editPath := path + "/" + sent.Message.ID.String()
	api.call("PATCH", editPath, alice.AccessToken, protocol.EditMessageRequest{Blocks: req.Blocks[1:]}, 200, &sent)
	if sent.Message.PlainText != "[图片] 地图.png\n[文件] 说明.pdf" {
		t.Fatalf("edited preview: %q", sent.Message.PlainText)
	}
	file.SizeBytes = 0
	image.Width = new(int64(-1))
	for _, invalid := range []protocol.RichBlock{{Value: image}, {Value: file}} {
		api.call("PATCH", editPath, alice.AccessToken, protocol.EditMessageRequest{Blocks: []protocol.RichBlock{invalid}}, 400, nil)
	}
}
