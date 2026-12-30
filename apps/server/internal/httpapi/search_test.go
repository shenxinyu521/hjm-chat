package httpapi

import (
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
)

func TestSearchMessagesHTTPParameters(t *testing.T) {
	api := newAPI(t, nil)
	const path = "/messages/search?"
	api.wantError("GET", path+"q=test", "", nil, 401, "unauthorized")
	api.wantError("GET", path+"q=test", "invalid", nil, 401, "unauthorized")
	token := api.register("alice").AccessToken
	id := uuid.NewString()
	for _, params := range []string{
		"", "q=", "q=+%09", "q=%ff", "q=%00", "q=%ZZ", "q=" + url.QueryEscape(strings.Repeat("字", 101)),
		"q=x&q=y", "q=x&extra=1", "q=x&limit=", "q=x&limit=0", "q=x&limit=51", "q=x&limit=1.5",
		"q=x&limit=1&limit=2", "q=x&offset=-1", "q=x&offset=a", "q=x&offset=9007199254740992",
		"q=x&offset=9223372036854775808", "q=x&conversation_id=", "q=x&conversation_id=bad",
		"q=x&conversation_id=" + uuid.Nil.String(), "q=x&conversation_id=" + strings.ReplaceAll(id, "-", ""),
		"q=x&conversation_id=urn:uuid:" + id, "q=x&conversation_id=" + id + "&conversation_id=" + id,
	} {
		api.wantError("GET", path+params, token, nil, 400, "invalid_request")
	}
	api.wantError("GET", path+"q=x&conversation_id="+id, token, nil, 403, "forbidden")
	var empty protocol.SearchMessagesResponse
	api.call("GET", path+"q="+url.QueryEscape(strings.Repeat("字", 100))+"&limit=50&offset=9007199254740991", token, nil, 200, &empty)
	if empty.Hits == nil || len(empty.Hits) != 0 || empty.Total != 0 || empty.HasMore {
		t.Fatalf("expected an empty page: %+v", empty)
	}
}

func TestSearchMessagesHTTPVisibility(t *testing.T) {
	api := newAPI(t, nil)
	alice, bob, carol := api.register("alice"), api.register("bobby"), api.register("carol")
	a, b := alice.AccessToken, bob.AccessToken
	dm := directChat(api, alice, bob)
	group := api.group(bob, actorOf(alice))
	private := directChat(api, bob, carol)
	send := func(chat protocol.Conversation, text string) protocol.Message {
		t.Helper()
		var out protocol.MessageResponse
		api.call("POST", "/conversations/"+chat.ID.String()+"/messages", b, textRequest(text), 200, &out)
		return out.Message
	}
	check := func(token, term, params string, total int64, more bool, want ...protocol.Message) {
		t.Helper()
		var page protocol.SearchMessagesResponse
		path := "/messages/search?q=" + url.QueryEscape(term) + params
		api.call("GET", path, token, nil, 200, &page)
		if page.Hits == nil || len(page.Hits) != len(want) || page.Total != total || page.HasMore != more {
			t.Fatalf("%s: want %d of %d, more=%t, got %+v", path, len(want), total, more, page)
		}
		for i, msg := range want {
			hit := page.Hits[i]
			if hit.MessageID != msg.ID || hit.ConversationID != msg.ConversationID || hit.Seq != msg.Seq ||
				hit.SenderID == nil || *hit.SenderID != bob.User.ID || hit.SenderKind != protocol.SenderKindHuman ||
				hit.PlainText != msg.PlainText || !hit.CreatedAt.Equal(msg.CreatedAt) {
				t.Fatalf("%s: hit %d = %+v, want message %+v", path, i, hit, msg)
			}
		}
	}

	first := send(dm, `周会 Draft 100%_path\`)
	second := send(group, "群周会 DRAFT")
	send(private, "群周会 draft")
	check(a, "  dRaFt　", "", 2, false, second, first)
	check(a, "群", "", 1, false, second)
	check(a, `%_path\`, "", 1, false, first)
	check(a, "周会", "&limit=1&offset=0", 2, true, second)
	check(a, "周会", "&limit=1&offset=1", 2, false, first)
	check(a, "周会", "&offset=3", 2, false)
	api.wantError("GET", "/messages/search?q=draft&conversation_id="+private.ID.String(), a, nil, 403, "forbidden")

	scope := "&conversation_id=" + dm.ID.String()
	check(a, "draft", scope, 1, false, first)
	messagePath := "/conversations/" + dm.ID.String() + "/messages/" + first.ID.String()
	var edited protocol.MessageResponse
	api.call("PATCH", messagePath, b, protocol.EditMessageRequest{Blocks: textRequest("周会 终稿").Blocks}, 200, &edited)
	check(a, "draft", scope, 0, false)
	check(a, "终稿", "", 1, false, edited.Message)
	api.call("POST", messagePath+"/recall", b, nil, 200, nil)
	check(a, "终稿", "", 0, false)

	// Hiding is per member. A later message must not restore search access to older ones.
	old := send(dm, "周会 旧记录")
	boundary := send(dm, "周会 隐藏边界")
	api.call("PATCH", "/conversations/"+dm.ID.String()+"/preferences", a, protocol.UpdateConversationPreferencesRequest{Hide: new(true)}, 200, nil)
	check(a, "周会", scope, 0, false)
	fresh := send(dm, "周会 新记录")
	check(a, "周会", scope, 1, false, fresh)
	check(a, "周会", "", 2, false, fresh, second)
	check(b, "周会", scope, 3, false, fresh, boundary, old)
}
