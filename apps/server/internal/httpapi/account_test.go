package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/hjm-chat/hjm-chat/apps/server/internal/protocol"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/service"
	"github.com/hjm-chat/hjm-chat/apps/server/internal/store"
)

func (a apiTest) wantError(method, path, token string, in any, status int, code string) {
	a.t.Helper()
	var failure protocol.APIError
	a.call(method, path, token, in, status, &failure)
	if failure.Error.Code != code {
		a.t.Fatalf("%s %s: want %q, got %q", method, path, code, failure.Error.Code)
	}
}

func TestV02RoutesRequireAuthentication(t *testing.T) {
	api := newAPI(t, nil)
	id := uuid.NewString()
	friend := "/friends/" + id
	chat := "/conversations/" + id
	message := chat + "/messages/" + uuid.NewString()
	for _, route := range []struct{ method, path string }{
		{"PATCH", "/admin/users/" + id + "/chat-no"},
		{"PATCH", "/users/me"},
		{"POST", "/auth/password"},
		{"GET", "/auth/sessions"},
		{"DELETE", "/auth/sessions/" + id},
		{"PATCH", friend + "/remark"},
		{"DELETE", friend},
		{"POST", friend + "/block"},
		{"DELETE", friend + "/block"},
		{"GET", "/friends/blocked"},
		{"PATCH", chat},
		{"PATCH", chat + "/members/" + uuid.NewString() + "/role"},
		{"POST", chat + "/transfer-owner"},
		{"POST", chat + "/leave"},
		{"DELETE", chat},
		{"PATCH", chat + "/preferences"},
		{"PATCH", message},
		{"POST", message + "/recall"},
		{"PUT", message + "/reactions"},
	} {
		api.wantError(route.method, route.path, "", nil, 401, "unauthorized")
	}
}

func TestChatNumbersSearchAssignmentAndAudit(t *testing.T) {
	api := newAPI(t, nil)
	req := protocol.RegisterRequest{Email: "first@example.invalid", Username: new("123456"), DisplayName: "创始人", Password: "password"}
	api.call("POST", "/auth/register", "", req, 400, nil)
	req.Username = nil
	var owner, member, login protocol.AuthResponse
	api.call("POST", "/auth/register", "", req, 201, &owner)
	if owner.User.ChatNo != "100001" || owner.User.Username != "u_100001" || owner.User.Role != protocol.RoleOwner || owner.User.Bio == nil {
		t.Fatalf("unexpected first account: %+v", owner.User)
	}
	req.Email = "second@example.invalid"
	req.DisplayName = "第二位用户"
	api.call("POST", "/auth/register", "", req, 201, &member)
	no := member.User.ChatNo
	if len(no) < 6 || len(no) > 8 || store.IsReservedVanityNo(no) || member.User.Username != "u_"+no || member.User.Bio == nil {
		t.Fatalf("unexpected auto-assignment: %+v", member.User)
	}
	api.call("POST", "/auth/register", "", req, 409, nil)
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: no, Password: req.Password}, 200, &login)
	if login.User.ID != member.User.ID {
		t.Fatal("HJM login returned a different user")
	}
	var matches protocol.SearchUsersResponse
	a, b := owner.AccessToken, member.AccessToken
	api.call("GET", "/users/search?q="+no[:1], a, nil, 200, &matches)
	if len(matches.Users) != 0 {
		t.Fatal("partial search enumerated generated usernames")
	}
	// The name sorts before the generated username. Number hits must come first.
	other := api.register("aaa" + no)
	api.call("PATCH", "/users/me", b, protocol.UpdateProfileRequest{Bio: new("简介")}, 200, nil)
	api.call("GET", "/users/search?q="+no, a, nil, 200, &matches)
	if len(matches.Users) != 2 || matches.Users[0].ID != member.User.ID || matches.Users[0].ChatNo != no ||
		matches.Users[0].Bio == nil || *matches.Users[0].Bio != "简介" || matches.Users[1].ID != other.User.ID {
		t.Fatalf("incorrect number priority: %+v", matches)
	}
	path := "/admin/users/" + member.User.ID.String() + "/chat-no"
	vanity := protocol.AssignUserChatNoRequest{ChatNo: "888888"}
	api.call("PATCH", path, "", vanity, 401, nil)
	api.call("PATCH", path, b, vanity, 403, nil)
	api.call("PATCH", "/admin/users/"+uuid.NewString()+"/chat-no", a, vanity, 404, nil)
	for _, bad := range []string{"1234", "00000", "9999999999999", "1234a", " 12345"} {
		api.call("PATCH", path, a, protocol.AssignUserChatNoRequest{ChatNo: bad}, 400, nil)
	}
	var assigned protocol.UserResponse
	api.call("PATCH", path, a, vanity, 200, &assigned)
	if assigned.User.ChatNo != vanity.ChatNo || assigned.User.ID != member.User.ID ||
		assigned.User.Bio == nil || *assigned.User.Bio != "简介" || assigned.User.Username != member.User.Username {
		t.Fatalf("assignment: %+v", assigned)
	}
	api.wantError("PATCH", "/admin/users/"+owner.User.ID.String()+"/chat-no", a, vanity, 409, "conflict")
	var users protocol.AdminListUsersResponse
	api.call("GET", "/admin/users?q=888888", a, nil, 200, &users)
	if users.Total != 1 || len(users.Users) != 1 || users.Users[0].ChatNo != "888888" || users.Users[0].Bio == nil || *users.Users[0].Bio != "简介" {
		t.Fatalf("admin search: %+v", users)
	}
	var logs protocol.AdminListAuditLogsResponse
	api.call("GET", "/admin/audit-logs?action=admin.user.assign_chat_no", a, nil, 200, &logs)
	if logs.Total != 1 || len(logs.Logs) != 1 {
		t.Fatalf("assignment audit count: %+v", logs)
	}
	audit := logs.Logs[0]
	if audit.ActorID == nil || *audit.ActorID != owner.User.ID || audit.TargetType != "user" || audit.TargetID != member.User.ID.String() ||
		audit.Metadata["old_chat_no"] != no || audit.Metadata["new_chat_no"] != "888888" {
		t.Fatalf("assignment audit: %+v", audit)
	}
	if _, err := api.pool.Exec(t.Context(), "UPDATE users SET role='admin' WHERE id=$1", other.User.ID); err != nil {
		t.Fatal(err)
	}
	api.call("PATCH", path, other.AccessToken, protocol.AssignUserChatNoRequest{ChatNo: "10000"}, 200, &assigned)
	if assigned.User.ChatNo != "10000" {
		t.Fatal("admin could not assign short number")
	}
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: "10000", Password: req.Password}, 200, &login)
	if login.User.ID != member.User.ID || login.User.Bio == nil || *login.User.Bio != "简介" {
		t.Fatalf("short number login: %+v", login.User)
	}
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: no, Password: req.Password}, 401, nil)
}

func (a apiTest) sessions(token string) []protocol.SessionInfo {
	a.t.Helper()
	var out protocol.ListSessionsResponse
	a.call("GET", "/auth/sessions", token, nil, 200, &out)
	return out.Sessions
}

func TestProfilePasswordAndDeviceRevocation(t *testing.T) {
	api := newAPI(t, nil)
	user, other := api.register("primary"), api.register("other")
	token := user.AccessToken
	avatar := "/api/v1/attachments/" + uuid.NewString() + "?exp=20&sig=test"
	for _, patch := range []protocol.UpdateProfileRequest{
		{}, {DisplayName: new("   ")}, {DisplayName: new(strings.Repeat("名", 65))}, {Bio: new(strings.Repeat("界", 281))},
		{AvatarURL: new("javascript:alert(1)")}, {AvatarURL: new("//outside.invalid/avatar")}, {AvatarURL: new("http://")},
		{AvatarURL: new("/api/v1/attachments/../auth/me")},
	} {
		api.call("PATCH", "/users/me", token, patch, 400, nil)
	}
	bio := strings.Repeat("语", 280)
	name := strings.Repeat("名", 64)
	var profile protocol.MeResponse
	api.call("PATCH", "/users/me", token, protocol.UpdateProfileRequest{DisplayName: new(" " + name + " "), Bio: &bio, AvatarURL: &avatar}, 200, &profile)
	check := func(u protocol.User) {
		t.Helper()
		if u.Bio == nil || *u.Bio != bio || u.DisplayName != name || u.AvatarURL != avatar || u.ID != user.User.ID {
			t.Fatalf("lost profile fields: %+v", u)
		}
	}
	check(profile.User)
	api.call("GET", "/auth/me", token, nil, 200, &profile)
	check(profile.User)
	login := func(device string) protocol.AuthResponse {
		t.Helper()
		var result protocol.AuthResponse
		api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: user.User.ChatNo, Password: "password", DeviceName: &device}, 200, &result)
		check(result.User)
		return result
	}
	phone := login("phone")
	var tablet protocol.AuthResponse
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: login("tablet").RefreshToken}, 200, &tablet)
	check(tablet.User)
	current := api.sessions(token)
	if len(current) != 3 || !current[0].IsCurrent || current[1].IsCurrent || current[2].IsCurrent {
		t.Fatalf("current device: %+v", current)
	}
	devices := api.sessions(phone.AccessToken)
	if len(devices) != 3 || !devices[0].IsCurrent || devices[0].DeviceName != "phone" || devices[0].ID == current[0].ID {
		t.Fatalf("phone sessions: %+v", devices)
	}
	mainWS, phoneWS, tabletWS := api.socket(user), api.socket(phone), api.socket(tablet)
	revokePath := "/auth/sessions/" + devices[0].ID.String()
	api.call("DELETE", revokePath, other.AccessToken, nil, 404, nil)
	api.call("DELETE", "/auth/sessions/"+uuid.NewString(), token, nil, 404, nil)
	api.call("DELETE", revokePath, token, nil, 200, &protocol.AckResponse{})
	if _, err := readSocket(t, phoneWS); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked socket: %v", err)
	}
	api.call("GET", "/auth/me", phone.AccessToken, nil, 401, nil)
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: phone.RefreshToken}, 401, nil)
	for _, password := range []string{"password", "1234567", "密码过短"} {
		api.call("POST", "/auth/password", token, protocol.ChangePasswordRequest{CurrentPassword: "password", NewPassword: password}, 400, nil)
	}
	change := protocol.ChangePasswordRequest{CurrentPassword: "wrong", NewPassword: "new-password"}
	api.wantError("POST", "/auth/password", token, change, 401, "invalid_credentials")
	api.call("GET", "/auth/me", tablet.AccessToken, nil, 200, nil)
	change.CurrentPassword = "password"
	api.call("POST", "/auth/password", token, change, 200, &protocol.AckResponse{})
	if _, err := readSocket(t, tabletWS); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("password change socket: %v", err)
	}
	ping, err := service.EncodeFrame(protocol.ClientPing, "alive", protocol.EmptyPayload{})
	if err != nil {
		t.Fatal(err)
	}
	if err := mainWS.Write(t.Context(), websocket.MessageText, ping); err != nil {
		t.Fatal(err)
	}
	if frame, err := readSocket(t, mainWS); err != nil || frame.Type != protocol.ClientPong || frame.ReqID != "alive" {
		t.Fatalf("current socket lost: %+v %v", frame, err)
	}
	api.call("GET", "/auth/me", tablet.AccessToken, nil, 401, nil)
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: tablet.RefreshToken}, 401, nil)
	if got := api.sessions(token); len(got) != 1 || got[0].ID != current[0].ID || !got[0].IsCurrent {
		t.Fatalf("remaining sessions: %+v", got)
	}
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: user.User.Email, Password: "password"}, 401, nil)
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: user.User.Email, Password: change.NewPassword}, 200, nil)
	for _, url := range []string{"https://example.invalid/photo", ""} {
		api.call("PATCH", "/users/me", token, protocol.UpdateProfileRequest{AvatarURL: &url}, 200, &profile)
		avatar = url
		check(profile.User)
	}
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: user.RefreshToken}, 200, nil)
}

func TestAttachmentMountAuthAndDeadline(t *testing.T) {
	api := newAPI(t, func(opts *RouterOptions) {
		opts.MountAttachmentRoutes = func(r chi.Router, requireAuth func(http.Handler) http.Handler, userID func(context.Context) (uuid.UUID, bool), tryAuth func(*http.Request) (uuid.UUID, bool)) {
			r.With(requireAuth).Post("/api/v1/attachments", func(w http.ResponseWriter, r *http.Request) {
				id, ok := userID(r.Context())
				sid, hasSession := SessionIDFromContext(r.Context())
				deadline, hasDeadline := r.Context().Deadline()
				if !ok || id == uuid.Nil || !hasSession || sid == uuid.Nil || !hasDeadline || time.Until(deadline) < 45*time.Second || time.Until(deadline) > 60*time.Second {
					t.Error("missing authentication or incorrect upload deadline")
				}
				if err := protocol.WriteJSON(w, 201, protocol.AckResponse{Ok: true}); err != nil {
					t.Error(err)
				}
			})
			r.Get("/api/v1/attachments/{id}", func(w http.ResponseWriter, r *http.Request) {
				id, ok := tryAuth(r)
				if !ok {
					if id != uuid.Nil {
						t.Error("unauthorized ID exposed")
					}
					writeError(w, r, service.ErrUnauthorized)
					return
				}
				if id.String() != chi.URLParam(r, "id") {
					t.Error("incorrect Bearer identity")
				}
				if err := protocol.WriteJSON(w, 200, protocol.AckResponse{Ok: true}); err != nil {
					t.Error(err)
				}
			})
		}
	})
	u := api.register("uploader")
	api.call("POST", "/attachments", "", nil, 401, nil)
	api.call("POST", "/attachments", u.AccessToken, nil, 201, nil)
	path := "/attachments/" + u.User.ID.String()
	api.call("GET", path, "", nil, 401, nil)
	api.call("GET", path, "bad", nil, 401, nil)
	api.call("GET", path, u.AccessToken, nil, 200, nil)
	api.call("DELETE", "/auth/sessions/"+api.sessions(u.AccessToken)[0].ID.String(), u.AccessToken, nil, 200, nil)
	api.call("GET", path, u.AccessToken, nil, 401, nil)
}

func TestRefreshAndLogoutCloseOnlyReplacedSockets(t *testing.T) {
	api := newAPI(t, nil)
	u := api.register("several")
	var independent, rotated protocol.AuthResponse
	api.call("POST", "/auth/login", "", protocol.LoginRequest{Identifier: u.User.Username, Password: "password"}, 200, &independent)
	first, second, keep := api.socket(u), api.socket(u), api.socket(independent)
	api.call("POST", "/auth/refresh", "", protocol.RefreshRequest{RefreshToken: u.RefreshToken}, 200, &rotated)
	for _, old := range []*websocket.Conn{first, second} {
		if _, err := readSocket(t, old); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatalf("session rotation left an old socket: %v", err)
		}
	}
	replacement := api.socket(rotated)
	for range 2 {
		api.call("POST", "/auth/logout", "", protocol.LogoutRequest{RefreshToken: rotated.RefreshToken}, 200, &protocol.AckResponse{})
	}
	if _, err := readSocket(t, replacement); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("logout left an old socket: %v", err)
	}
	sendSocket(t, keep, protocol.ClientPing, protocol.EmptyPayload{})
	socketEvent[protocol.EmptyPayload](t, keep, protocol.ClientPong)
}
