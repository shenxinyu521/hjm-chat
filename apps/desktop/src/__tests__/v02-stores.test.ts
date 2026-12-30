import {
  ClientToServerFrameSchema, RichBlockSchema, ServerToClientFrameSchema, type Attachment,
  type AuthResponse, type Conversation, type ConversationMember, type FriendRequest, type Message,
  type PublicUser, type SessionInfo,
} from "@hjm/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import wire from "../../../../contracts/examples/wire.json";
import { ApiError, detailText, errorText, resolveMediaUrl } from "../api/httpClient";
import { api, useAuthStore } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { useSocialStore } from "../stores/socialStore";
import { emptyTimeline, isMuted, isPinned, myMember, sortConversations, unread } from "../stores/timeline";
import { useUIStore } from "../stores/uiStore";

const frames = wire.ServerToClient.map((frame) => ServerToClientFrameSchema.parse(frame));
const { user } = frames.find((frame) => frame.type === "auth.ok")!.payload;
const { message } = frames.find((frame) => frame.type === "message.created")!.payload;
const id = message.conversation_id;
const ts = message.created_at;
const session: AuthResponse = {
  user, access_token: "test-access", refresh_token: "test-refresh", expires_at: "2026-12-30T14:50:00Z",
};
const rotated = { ...session, access_token: "new-access", refresh_token: "new-refresh" };
const auth = useAuthStore.getState;
const chat = useChatStore.getState;
const social = useSocialStore.getState;
const ui = useUIStore.getState;
const fetcher = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
const ok = () => Response.json({ ok: true });
const failure = (code: string, status: number) => Response.json({ error: { code, message: "error" } }, { status });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", fetcher.mockReset());
  useAuthStore.setState({ session, phase: "authenticated" });
  ui().reset();
});

afterEach(() => {
  chat().reset();
  auth().reset();
  social().reset();
  vi.useRealTimers();
});

describe("attachment transport", () => {
  const file = new File(["abc"], "说明.txt", { type: "text/plain" });
  const attachment: Attachment = {
    id: crypto.randomUUID(), uploader_id: user.id, conversation_id: id, kind: "file",
    filename: file.name, mime_type: file.type, size_bytes: file.size, width: null, height: null,
    url: "/api/v1/attachments/example?exp=123&sig=abc", created_at: ts,
  };
  const success = () => Response.json({ attachment }, { status: 201 });

  it("shares one refresh across multipart and JSON requests and replays each once", async () => {
    fetcher.mockImplementation(async (url, options) => {
      if (url.endsWith("/refresh")) return Response.json(rotated);
      if (new Headers(options.headers).get("Authorization") === "Bearer test-access") {
        return failure("unauthorized", 401);
      }
      return url.endsWith("/attachments") ? success() : Response.json({ user });
    });
    const result = await Promise.all([
      api.uploadAttachment({ file, kind: "file", conversationId: id }),
      api.request("getMe"),
    ]);
    expect(result).toEqual([attachment, { user }]);
    expect(fetcher).toHaveBeenCalledTimes(5);
    const calls = (path: string) => fetcher.mock.calls.filter(([url]) => url === "/api/v1/" + path);
    expect(calls("auth/refresh")).toHaveLength(1);
    expect(calls("auth/me")).toHaveLength(2);
    const uploads = calls("attachments");
    expect(uploads).toHaveLength(2);
    for (const [index, [, options]] of uploads.entries()) {
      expect(options.method).toBe("POST");
      const headers = new Headers(options.headers);
      expect(headers.get("Authorization")).toBe(index ? "Bearer new-access" : "Bearer test-access");
      expect(headers.has("Content-Type")).toBe(false);
      expect(options.body).toBeInstanceOf(FormData);
      const form = options.body as FormData;
      expect(form.get("file")).toMatchObject({ name: file.name, size: file.size, type: file.type });
      expect(form.get("kind")).toBe("file");
      expect(form.get("conversation_id")).toBe(id);
    }
  });

  it("uses the native endpoint, honors an explicit Blob filename and omits a missing conversation", async () => {
    vi.stubGlobal("isTauri", true);
    fetcher.mockResolvedValueOnce(success());
    await api.uploadAttachment({ file: new Blob(["abc"]), filename: "头像.png", kind: "avatar" });
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://chat.sunwell.best/api/v1/attachments");
    const form = options.body as FormData;
    expect(form.get("file")).toMatchObject({ name: "头像.png", size: 3 });
    expect(form.get("kind")).toBe("avatar");
    expect(form.has("conversation_id")).toBe(false);
  });

  it("validates the complete response and surfaces structured errors", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ attachment: { ...attachment, size_bytes: 0 } }, { status: 201 }))
      .mockResolvedValueOnce(failure("file_too_large", 413));
    await expect(api.uploadAttachment({ file, kind: "file" })).rejects.toThrow("服务响应格式异常");
    const error = await api.uploadAttachment({ file, kind: "file" }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 413, detail: { code: "file_too_large" } });
    expect(errorText(error)).toBe("文件大小超出限制");
  });

  it("stops on the second 401 and refuses further uploads until login", async () => {
    fetcher.mockResolvedValueOnce(failure("unauthorized", 401)).mockResolvedValueOnce(Response.json(rotated))
      .mockResolvedValueOnce(failure("unauthorized", 401));
    await expect(api.uploadAttachment({ file, kind: "file" })).rejects.toMatchObject({ status: 401 });
    expect(auth().session).toBeNull();
    await expect(api.uploadAttachment({ file, kind: "file" })).rejects.toThrow("请先登录");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not replay a canceled upload or cancel the shared refresh needed by another request", async () => {
    const refresh = deferred<Response>();
    const started = deferred<void>();
    fetcher.mockImplementation(async (url, options) => {
      if (url.endsWith("/refresh")) {
        started.resolve();
        return refresh.promise;
      }
      return new Headers(options.headers).get("Authorization") === "Bearer test-access"
        ? failure("unauthorized", 401) : Response.json({ user });
    });
    const controller = new AbortController();
    const upload = api.uploadAttachment({ file, kind: "file", signal: controller.signal });
    const profile = api.request("getMe");
    await started.promise;
    controller.abort();
    refresh.resolve(Response.json(rotated));
    await expect(upload).rejects.toMatchObject({ name: "AbortError" });
    await expect(profile).resolves.toEqual({ user });
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/attachments"))).toHaveLength(1);
    expect(auth().session).toEqual(rotated);
  });

  it("aborts on demand and gives each upload 60 seconds", async () => {
    vi.useFakeTimers();
    fetcher.mockImplementation((_, { signal }) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    }));
    const controller = new AbortController();
    const canceled = api.uploadAttachment({ file, kind: "file", signal: controller.signal });
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    const expired = expect(api.uploadAttachment({ file, kind: "file" })).rejects.toThrow("连接超时");
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetcher.mock.calls[1]![1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expired;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves signed paths in Web and absolute HTTP(S) URLs in both environments", () => {
    for (const native of [false, true]) {
      vi.stubGlobal("isTauri", native);
      expect(resolveMediaUrl(attachment.url)).toBe((native ? "https://chat.sunwell.best" : "") + attachment.url);
      for (const url of ["https://cdn.example.org/image.png", "http://cdn.example.org/image.png"]) {
        expect(resolveMediaUrl(url)).toBe(url);
      }
      for (const url of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:x", "data:text/html,x",
        "file:///tmp/test", "//cdn.example.org", "/\\cdn.example.org"]) {
        expect(resolveMediaUrl(url)).toBe("");
      }
    }
  });

  it.each([
    ["file_too_large", "文件大小超出限制"],
    ["unsupported_media_type", "不支持的文件格式"],
    ["invalid_media", "图片文件损坏或格式无效"],
    ["recall_window_expired", "已超过 2 分钟撤回时限"],
    ["conversation_disbanded", "该群聊已解散"],
    ["blocked", "对方已被拉黑或无法接收消息"],
  ])("localizes %s", (code, expected) => {
    expect(detailText({ code, message: "error" })).toBe(expected);
  });
});

describe("account and devices", () => {
  const registration = {
    email: user.email, display_name: user.display_name, password: "test-password",
    invite_code: "INV-02", device_name: "Desktop",
  };
  const here: SessionInfo = {
    id: crypto.randomUUID(), device_name: "Desktop", created_at: ts, expires_at: session.expires_at, is_current: true,
  };
  const other = { ...here, id: crypto.randomUUID(), device_name: "Laptop", is_current: false };
  const password = { current_password: "old-password", new_password: "new-password" };

  it("registers without a username and keeps the welcome number through profile and WS updates", async () => {
    auth().reset();
    const changes = { display_name: "明月", bio: "你好" };
    const updated = { ...user, ...changes };
    fetcher.mockResolvedValueOnce(Response.json(session, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ user: updated })).mockResolvedValueOnce(ok());
    await auth().register(registration);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toEqual(registration);
    expect(auth().newlyIssuedChatNo).toBe(user.chat_no);
    auth().updateUser(user);
    await expect(auth().updateProfile(changes)).resolves.toEqual(updated);
    expect(fetcher).toHaveBeenCalledWith("/api/v1/users/me", expect.objectContaining({ method: "PATCH" }));
    expect(auth().session?.user).toEqual(updated);
    expect(JSON.parse(localStorage.getItem("hjm-chat.session")!)).toEqual({ ...session, user: updated });
    expect(auth().newlyIssuedChatNo).toBe(user.chat_no);
    auth().clearNewlyIssuedChatNo();
    expect(auth().newlyIssuedChatNo).toBeNull();
    await auth().logout();
    expect(auth().session).toBeNull();
  });

  it("loads sessions, removes a remote device and signs out locally when revoking this device", async () => {
    useAuthStore.setState({ newlyIssuedChatNo: user.chat_no });
    fetcher.mockResolvedValueOnce(Response.json({ sessions: [here, other] }))
      .mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok());
    const loading = auth().loadSessions();
    expect(auth().loadingSessions).toBe(true);
    await loading;
    expect(auth().sessions).toEqual([here, other]);
    await auth().revokeSession(other.id);
    expect(auth().sessions).toEqual([here]);
    expect(auth().session).toEqual(session);
    await auth().revokeSession(here.id);
    expect(auth()).toMatchObject({
      phase: "guest", session: null, newlyIssuedChatNo: null, sessions: [], loadingSessions: false,
    });
    expect(localStorage.getItem("hjm-chat.session")).toBeNull();
    expect(fetcher.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
      ["/api/v1/auth/sessions", "GET"], ["/api/v1/auth/sessions/" + other.id, "DELETE"],
      ["/api/v1/auth/sessions/" + here.id, "DELETE"],
    ]);
  });

  it("preserves login on a wrong password and drops revoked devices after a successful change", async () => {
    useAuthStore.setState({ sessions: [here, other] });
    fetcher.mockResolvedValueOnce(failure("invalid_credentials", 401)).mockResolvedValueOnce(ok());
    await expect(auth().changePassword(password)).rejects.toMatchObject({ status: 401 });
    expect(auth().session).toEqual(session);
    expect(auth().sessions).toEqual([here, other]);
    await auth().changePassword(password);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/password",
      expect.objectContaining({ method: "POST", body: JSON.stringify(password) }));
    expect(auth().sessions).toEqual([here]);
  });

  it("recovers after a failed device list and ignores the previous login's late result", async () => {
    const old = deferred<Response>();
    fetcher.mockResolvedValueOnce(failure("forbidden", 403)).mockReturnValueOnce(old.promise);
    await auth().loadSessions();
    expect(auth()).toMatchObject({ loadingSessions: false, sessionsError: "你没有执行此操作的权限" });
    const loading = auth().loadSessions();
    auth().reset();
    useAuthStore.setState({ session: rotated, phase: "authenticated" });
    old.resolve(Response.json({ sessions: [other] }));
    await loading;
    expect(auth()).toMatchObject({ sessions: [], loadingSessions: false, sessionsError: "" });
  });
});

describe("friend and block lists", () => {
  const me: PublicUser = {
    id: user.id, chat_no: user.chat_no, username: user.username, display_name: user.display_name, avatar_url: "",
  };
  const friend = { ...me, id: crypto.randomUUID(), chat_no: "310912", username: "first" };
  const peer = { ...me, id: crypto.randomUUID(), chat_no: "310913", username: "second" };

  function request(requester: PublicUser, addressee: PublicUser): FriendRequest {
    return {
      requester, addressee, friendship: {
        id: crypto.randomUUID(), requester_id: requester.id, addressee_id: addressee.id,
        status: "pending", created_at: ts, updated_at: ts,
      },
    };
  }

  beforeEach(() => useSocialStore.setState({ friends: [friend, peer] }));

  it("updates and clears a remark, then removes the specified friend only", async () => {
    fetcher.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok());
    await social().updateRemark(friend.id, "同学");
    expect(social().friends).toEqual([{ ...friend, remark: "同学" }, peer]);
    expect(fetcher).toHaveBeenCalledWith("/api/v1/friends/" + friend.id + "/remark",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ remark: "同学" }) }));
    await social().updateRemark(friend.id, "");
    expect(social().friends[0]?.remark).toBe("");
    await social().removeFriend(friend.id);
    expect(fetcher).toHaveBeenLastCalledWith("/api/v1/friends/" + friend.id, expect.objectContaining({ method: "DELETE" }));
    expect(social().friends).toEqual([peer]);
  });

  it("clears requests in both directions, refreshes the blocked list and unblocks locally", async () => {
    const keep = request(peer, me);
    useSocialStore.setState({ requests: [request(me, friend), request(friend, me), keep] });
    fetcher.mockResolvedValueOnce(ok()).mockResolvedValueOnce(Response.json({ friends: [friend] }))
      .mockResolvedValueOnce(ok());
    await social().blockUser(friend.id);
    expect(social()).toMatchObject({ friends: [peer], requests: [keep], blocked: [friend], loadingBlocked: false });
    await social().unblockUser(friend.id);
    expect(social().blocked).toEqual([]);
    expect(social().friends).toEqual([peer]);
    const url = "/api/v1/friends/" + friend.id + "/block";
    expect(fetcher.mock.calls.map(([path, options]) => [path, options.method])).toEqual([
      [url, "POST"], ["/api/v1/friends/blocked", "GET"], [url, "DELETE"],
    ]);
  });

  it("keeps a late list from restoring an unblocked user and exposes load failures", async () => {
    const old = deferred<Response>();
    useSocialStore.setState({ blocked: [friend, peer] });
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(ok()).mockResolvedValueOnce(failure("forbidden", 403));
    const loading = social().loadBlocked();
    expect(social().loadingBlocked).toBe(true);
    await social().unblockUser(friend.id);
    old.resolve(Response.json({ friends: [friend, peer] }));
    await loading;
    expect(social().blocked).toEqual([peer]);
    await social().loadBlocked();
    expect(social()).toMatchObject({ loadingBlocked: false, blockedError: "你没有执行此操作的权限", blocked: [peer] });
    social().reset();
    expect(social()).toMatchObject({ blockedError: "", blocked: [] });
  });
});

describe("desktop feature state", () => {
  it("persists the opt-in and clears transient lightbox state on close or reset", () => {
    const image = { url: "/media/photo.png", filename: "照片.png" };
    expect(ui()).toMatchObject({ agentsEnabled: false, lightboxUrl: null });
    ui().setAgentsEnabled(true);
    expect(localStorage.getItem("hjm-chat.agents-enabled")).toBe("true");
    ui().openLightbox(image.url, image.filename);
    expect(ui().lightboxUrl).toEqual(image);
    ui().closeLightbox();
    expect(ui().lightboxUrl).toBeNull();
    ui().openLightbox(image);
    ui().reset();
    expect(ui()).toMatchObject({ agentsEnabled: true, lightboxUrl: null });
    ui().setAgentsEnabled(false);
    ui().reset();
    expect(ui().agentsEnabled).toBe(false);
  });

  it("works in memory when localStorage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    ui().reset();
    expect(ui().agentsEnabled).toBe(false);
    ui().setAgentsEnabled(true);
    expect(ui().agentsEnabled).toBe(true);
  });
});

const serverRoom = frames.find((frame) => frame.type === "conversation.updated")!.payload.conversation;
const mine: ConversationMember = {
  ...serverRoom.members![0]!, last_read_seq: 0, is_pinned: false, pinned_at: null, is_muted: false,
};
const member: ConversationMember = { ...mine, actor_id: crypto.randomUUID(), role: "member" };
const later = "2026-12-29T15:00:00Z";
const room: Conversation = {
  ...serverRoom, title: "小组", announcement: "", group_no: "48291706", last_seq: 0,
  last_message_at: null, created_at: ts, updated_at: ts, members: [mine, member],
};
const otherId = crypto.randomUUID();
const otherRoom: Conversation = {
  ...room, id: otherId, title: "另一个群", group_no: "31249257", created_at: later,
  members: [{ ...mine, conversation_id: otherId }],
};
const messages = () => chat().timelines[id]?.messages ?? [];
const currentRoom = () => chat().conversations.find((c) => c.id === id)!;
const order = () => chat().conversations.map((c) => c.id);
const created = (row: Message) => chat().receive({ type: "message.created", ts, payload: { message: row } });
const updated = (row: Message) => chat().receive({ type: "message.updated", ts, payload: { message: row } });
const broadcast = (conversation: Conversation) => chat().receive({ type: "conversation.updated", ts, payload: { conversation } });
const edited: Message = {
  ...message, edited_at: later, updated_at: later, plain_text: "已修改",
  blocks: [{ type: "markdown", id: "text", text: "已修改" }],
};
const recalled: Message = {
  ...message, status: "recalled", recalled_at: later, updated_at: later, plain_text: "", blocks: [],
};
const reaction = { emoji: "👍", count: 1, user_ids: [user.id] };
const nextMessage: Message = {
  ...message, seq: 2, id: crypto.randomUUID(), client_msg_id: "second", plain_text: "第二条",
  blocks: [{ type: "markdown", id: "text", text: "第二条" }], created_at: later, updated_at: later,
};

function setupRooms() {
  useChatStore.setState({ userId: user.id, activeId: id, conversations: [otherRoom, room] });
}

describe("quoted messages and realtime updates", () => {
  beforeEach(setupRooms);

  it("sends a text reply with a local preview and preserves the original target on retry", () => {
    const send = vi.spyOn(socket, "send").mockReturnValueOnce(false).mockReturnValue(true);
    created(message);
    const other = { ...message, id: crypto.randomUUID(), conversation_id: otherId };
    chat().setReplyTo(otherId, other);
    chat().setReplyTo(id, message);
    chat().setDraft(id, "回复");
    chat().send(id, "  ");
    expect(chat().replyTo[id]).toBe(message);
    chat().send(id, "回复");
    const pending = messages().at(-1)!;
    expect(pending).toMatchObject({
      delivery: "failed", seq: 0, reply_to_message_id: message.id, plain_text: "回复",
      reply_preview: {
        id: message.id, sender_id: user.id, sender_kind: "human", seq: 1,
        plain_text: message.plain_text, status: "final",
      },
    });
    expect(chat().drafts[id]).toBe("");
    expect(chat().replyTo[id]).toBeUndefined();
    expect(chat().replyTo[otherId]).toBe(other);
    chat().setReplyTo(id, nextMessage);
    chat().retry(id, pending.client_msg_id!);
    expect(messages().at(-1)?.delivery).toBe("pending");
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(ClientToServerFrameSchema.parse({ ...send.mock.calls[0]![0], ts })).toMatchObject({
      type: "message.send", req_id: pending.client_msg_id, payload: {
        conversation_id: id, client_msg_id: pending.client_msg_id, reply_to_message_id: message.id,
        blocks: [{ type: "markdown", text: "回复" }], plain_text: "回复",
      },
    });
    expect(chat().replyTo[id]).toBe(nextMessage);
    chat().setReplyTo(id, null);
    expect(chat().replyTo[id]).toBeUndefined();
  });

  it("sends uploaded image and file blocks, keeps reply_preview local and deduplicates the echo", () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    const blocks = wire.blocks.filter((b) => b.type === "image" || b.type === "file").map((b) => RichBlockSchema.parse(b));
    created(message);
    chat().setReplyTo(id, message);
    chat().setDraft(id, "上传期间输入的文字");
    chat().sendBlocks(id, []);
    expect(chat().replyTo[id]).toBe(message);
    chat().sendBlocks(id, blocks);
    const pending = messages().at(-1)!;
    const plain_text = "[图片] latency.png\n[文件] 变更说明.txt";
    expect(pending).toMatchObject({
      blocks, plain_text, delivery: "pending", reply_to_message_id: message.id,
      reply_preview: { id: message.id, plain_text: message.plain_text },
    });
    expect(chat().replyTo[id]).toBeUndefined();
    expect(chat().drafts[id]).toBe("上传期间输入的文字");
    expect(ClientToServerFrameSchema.parse({ ...send.mock.calls[0]![0], ts }).payload).toEqual({
      blocks, plain_text, conversation_id: id, client_msg_id: pending.client_msg_id, reply_to_message_id: message.id,
    });
    created({
      ...nextMessage, client_msg_id: pending.client_msg_id, blocks, plain_text,
      reply_to_message_id: message.id, reply_preview: pending.reply_preview,
    });
    expect(messages()).toHaveLength(2);
    expect(messages()[1]?.delivery).toBeUndefined();
    chat().sendBlocks(id, blocks, "附件");
    expect(messages().at(-1)?.plain_text).toBe("附件");
    expect(send.mock.calls[1]![0].payload).not.toHaveProperty("reply_to_message_id");
  });

  it("corrects optimistic ack time and room order when the server echo arrives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T16:00:00Z"));
    vi.spyOn(socket, "send").mockReturnValue(true);
    chat().send(id, "一条消息");
    const client_msg_id = messages()[0]!.client_msg_id!;
    chat().receive({ type: "message.ack", ts, payload: {
      client_msg_id, message_id: message.id, conversation_id: id, seq: message.seq,
    } });
    expect(order()).toEqual([id, otherId]);
    created({ ...message, client_msg_id });
    expect(currentRoom().last_message_at).toBe(message.created_at);
    expect(order()).toEqual([otherId, id]);
    expect(messages()).toHaveLength(1);
  });

  it("removes recalled content from existing quotes even if a stale reply arrives later", () => {
    const reply = frames.find((frame) => frame.type === "message.updated")!.payload.message;
    created(message);
    created(reply);
    updated(recalled);
    expect(messages()[1]?.reply_preview).toMatchObject({ id: message.id, status: "recalled", plain_text: "" });
    created(reply);
    expect(messages()[1]?.reply_preview).toMatchObject({ status: "recalled", plain_text: "" });
  });

  it("merges an edit, reaction changes with equal timestamps, reply previews and a terminal recall", () => {
    created(message);
    chat().setReplyTo(id, message);
    updated(edited);
    expect(chat().replyTo[id]).toEqual(edited);
    expect(messages().at(-1)).toEqual(edited);
    const reacted = { ...edited, reactions: [reaction] };
    updated(reacted);
    expect(messages()).toEqual([reacted]);
    updated(edited);
    expect(messages()).toEqual([edited]);
    const reply = frames.find((frame) => frame.type === "message.updated")!.payload.message;
    updated(reply);
    expect(messages().at(-1)).toEqual(reply);
    updated({ ...reply, reply_preview: null, reactions: [] });
    expect(messages().at(-1)).toMatchObject({ reply_preview: null, reactions: [] });
    updated(recalled);
    updated(edited);
    created(message);
    expect(messages()[0]).toEqual(recalled);
    expect(messages().at(-1)?.id).toBe(reply.id);
    expect(currentRoom()).toMatchObject({ last_seq: reply.seq, last_message_at: reply.created_at });
  });

  it("ignores unedited and older history even when two edits are separated by microseconds", async () => {
    const latest = { ...edited, edited_at: "2026-12-29T15:00:00.123456Z" };
    const earlier = { ...message, edited_at: "2026-12-29T15:00:00.123455Z" };
    const history = deferred<Response>();
    fetcher.mockReturnValueOnce(history.promise);
    const loading = chat().loadMessages(id);
    updated(latest);
    updated(earlier);
    history.resolve(Response.json({ messages: [message], has_more: false }));
    await loading;
    expect(messages()).toEqual([latest]);
    updated({ ...latest, updated_at: ts, reactions: [reaction] });
    expect(messages()[0]?.reactions).toEqual([reaction]);
  });

  it("repairs the seq gap if a message update arrives before its create frame", () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    useChatStore.setState({ timelines: { [id]: { ...emptyTimeline, initialized: true, messages: [message] } } });
    const reply = frames.find((frame) => frame.type === "message.updated")!.payload.message;
    updated(reply);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 1, limit: 100 },
    });
    chat().receive({ type: "conversation.sync.result", ts, payload: {
      conversation_id: id, messages: [nextMessage, reply], has_more: false,
    } });
    expect(messages().map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  it("applies REST edits, toggles only my reaction and recalls without changing the room order", async () => {
    created(message);
    const others = { ...reaction, user_ids: [member.actor_id] };
    const first = { ...edited, reactions: [others] };
    const second = { ...edited, reactions: [{ ...reaction, count: 2, user_ids: [member.actor_id, user.id] }] };
    for (const row of [first, second, first, recalled]) fetcher.mockResolvedValueOnce(Response.json({ message: row }));
    await expect(chat().editMessage(id, message.id, edited.plain_text)).resolves.toEqual(first);
    expect(messages()).toEqual([first]);
    await expect(chat().toggleReaction(id, message.id, reaction.emoji)).resolves.toEqual(second);
    expect(messages()).toEqual([second]);
    await chat().toggleReaction(id, message.id, reaction.emoji);
    expect(messages()).toEqual([first]);
    await expect(chat().recallMessage(id, message.id)).resolves.toEqual(recalled);
    expect(messages()).toEqual([recalled]);
    expect(currentRoom()).toMatchObject({ last_seq: 1, last_message_at: ts });
    expect(order()).toEqual([otherId, id]);
    const path = "/api/v1/conversations/" + id + "/messages/" + message.id;
    expect(fetcher.mock.calls.map(([url, options]) =>
      [url, options.method, options.body && JSON.parse(String(options.body))])).toEqual([
      [path, "PATCH", { plain_text: edited.plain_text, blocks: edited.blocks }],
      [path + "/reactions", "PUT", { emoji: reaction.emoji, active: true }],
      [path + "/reactions", "PUT", { emoji: reaction.emoji, active: false }],
      [path + "/recall", "POST", undefined],
    ]);
  });

  it("leaves the original message untouched on failure and ignores late results after reset", async () => {
    created(message);
    const edit = deferred<Response>();
    const request = vi.spyOn(api, "request");
    fetcher.mockResolvedValueOnce(failure("recall_window_expired", 409)).mockReturnValueOnce(edit.promise);
    await expect(chat().recallMessage(id, message.id)).rejects.toMatchObject({ status: 409 });
    expect(messages()).toEqual([message]);
    const pending = chat().editMessage(id, message.id, "已修改");
    chat().reset();
    edit.resolve(Response.json({ message: edited }));
    await pending;
    expect(request).toHaveBeenCalledTimes(2);
    expect(chat()).toMatchObject({ timelines: {}, replyTo: {}, conversations: [] });
  });

  it("processes rapid reaction toggles against the last confirmed state", async () => {
    created(message);
    const first = deferred<Response>();
    fetcher.mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ message }));
    const add = chat().toggleReaction(id, message.id, reaction.emoji);
    const remove = chat().toggleReaction(id, message.id, reaction.emoji);
    first.resolve(Response.json({ message: { ...message, reactions: [reaction] } }));
    await Promise.all([add, remove]);
    expect(fetcher.mock.calls.map(([, options]) => JSON.parse(String(options.body)).active)).toEqual([true, false]);
    expect(messages()).toEqual([message]);
  });
});

describe("conversation ordering and group management", () => {
  const pinned = { ...mine, is_pinned: true, pinned_at: ts };
  const pinnedRoom = { ...room, members: [pinned, member] };
  const path = "/api/v1/conversations/" + id;

  beforeEach(setupRooms);

  it("sorts a copy by the current human's pins, pin time and recent activity", () => {
    const agent = { ...pinned, actor_kind: "agent" as const, is_muted: true };
    const plain = { ...room, members: [agent, mine, { ...member, is_pinned: true, is_muted: true }] };
    const newestPin = { ...room, id: crypto.randomUUID(), members: [{ ...pinned, pinned_at: later }] };
    const undated = { ...room, id: crypto.randomUUID(), members: [{ ...pinned, pinned_at: null }] };
    const recent = { ...room, id: crypto.randomUUID(), last_message_at: "2026-12-29T16:00:00Z" };
    const list = [plain, otherRoom, undated, pinnedRoom, newestPin, recent];
    expect(myMember(plain, user.id)).toBe(mine);
    expect(isMuted(plain, user.id)).toBe(false);
    expect(isPinned(plain, user.id)).toBe(false);
    expect(isPinned({ ...room, members: undefined }, user.id)).toBe(false);
    expect(sortConversations(list, user.id)).toEqual([newestPin, pinnedRoom, undated, recent, otherRoom, plain]);
    expect(list[0]).toBe(plain);
  });

  it("uses the same order after load, enter, message.created and conversation.updated", async () => {
    vi.spyOn(socket, "send").mockReturnValue(true);
    const initialized = { ...emptyTimeline, initialized: true };
    useChatStore.setState({ connection: "connected", timelines: { [id]: initialized, [otherId]: initialized } });
    fetcher.mockResolvedValueOnce(Response.json({ conversations: [otherRoom, pinnedRoom] }));
    await chat().loadConversations();
    expect(order()).toEqual([id, otherId]);
    chat().enter(otherRoom);
    expect(chat().activeId).toBe(otherId);
    expect(order()).toEqual([id, otherId]);
    created({ ...message, conversation_id: otherId, created_at: "2026-12-29T16:00:00Z" });
    expect(order()).toEqual([id, otherId]);
    broadcast(room);
    expect(order()).toEqual([otherId, id]);
    broadcast(serverRoom);
    expect(order()).toEqual([id, otherId]);
    expect(currentRoom()).toMatchObject({
      group_no: serverRoom.group_no, title: serverRoom.title, announcement: serverRoom.announcement,
    });
    expect(chat().activeId).toBe(otherId);
  });

  it("keeps live metadata, last_seq and read receipts when an older list finishes", async () => {
    const list = deferred<Response>();
    fetcher.mockReturnValueOnce(list.promise);
    useChatStore.setState({ timelines: { [id]: { ...emptyTimeline, initialized: true } } });
    const loading = chat().loadConversations();
    created(nextMessage);
    chat().receive({ type: "conversation.read.updated", ts, payload: {
      conversation_id: id, actor_id: user.id, actor_kind: "human", read_seq: 2,
    } });
    broadcast({ ...pinnedRoom, title: "新群名", announcement: "今天开会" });
    list.resolve(Response.json({ conversations: [otherRoom, room] }));
    await loading;
    expect(currentRoom()).toMatchObject({ last_seq: 2, last_message_at: later, title: "新群名", announcement: "今天开会" });
    expect(unread(currentRoom(), user.id)).toBe(0);
    expect(order()).toEqual([id, otherId]);
  });

  it("reconciles a later list's higher sequence with pending preference changes", async () => {
    const list = deferred<Response>();
    useChatStore.setState({ timelines: { [id]: { ...emptyTimeline, initialized: true } } });
    fetcher.mockReturnValueOnce(list.promise).mockResolvedValueOnce(Response.json({ member: pinned }));
    const loading = chat().loadConversations();
    await chat().updatePreferences(id, { is_pinned: true });
    list.resolve(Response.json({ conversations: [otherRoom, { ...room, last_seq: 8, last_message_at: later }] }));
    await loading;
    expect(isPinned(currentRoom(), user.id)).toBe(true);
    expect(currentRoom().last_seq).toBe(8);
  });

  it("keeps other rooms selected while explicitly hiding and restoring one", async () => {
    useChatStore.setState({ activeId: otherId });
    fetcher.mockResolvedValueOnce(Response.json({ member: mine }))
      .mockResolvedValueOnce(Response.json({ member: pinned }));
    await chat().updatePreferences(id, { hide: true });
    expect(order()).toEqual([otherId]);
    expect(chat().activeId).toBe(otherId);
    await chat().updatePreferences(id, { hide: false, is_pinned: true });
    expect(order()).toEqual([id, otherId]);
    expect(chat().activeId).toBe(otherId);
  });

  it("pins, mutes, unpins and hides until a genuinely new message arrives", async () => {
    created(message);
    const muted = { ...pinned, is_muted: true };
    const unpinned = { ...mine, is_muted: true };
    for (const change of [pinned, muted, unpinned, muted]) {
      fetcher.mockResolvedValueOnce(Response.json({ member: change }));
    }
    await chat().updatePreferences(id, { is_pinned: true });
    expect(order()).toEqual([id, otherId]);
    expect(isPinned(currentRoom(), user.id)).toBe(true);
    expect(myMember(currentRoom(), user.id)?.pinned_at).toBe(ts);
    await chat().updatePreferences(id, { is_muted: true });
    expect(isMuted(currentRoom(), user.id)).toBe(true);
    expect(isMuted(currentRoom(), member.actor_id)).toBe(false);
    await chat().updatePreferences(id, { is_pinned: false });
    expect(order()).toEqual([otherId, id]);
    expect(myMember(currentRoom(), user.id)?.pinned_at).toBeNull();
    await chat().updatePreferences(id, { hide: true, is_pinned: true });
    expect(chat().activeId).toBeNull();
    expect(order()).toEqual([otherId]);
    broadcast({ ...room, last_seq: 1, announcement: "新公告", members: undefined });
    updated(edited);
    created(message);
    expect(order()).toEqual([otherId]);
    created(nextMessage);
    expect(order()).toEqual([id, otherId]);
    expect(currentRoom()).toMatchObject({ last_seq: 2, last_message_at: later, announcement: "新公告" });
    expect(isMuted(currentRoom(), user.id)).toBe(true);
    expect(messages()).toEqual([edited, nextMessage]);
    expect(chat().activeId).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher).toHaveBeenLastCalledWith(path + "/preferences", expect.objectContaining({ method: "PATCH" }));
  });

  it("applies group edits, member promotion and ownership transfer from validated responses", async () => {
    const body = { title: "新群", announcement: "公告", avatar_url: "/avatar" };
    const updatedRoom = { ...room, ...body };
    const admin = { ...member, role: "admin" as const };
    const transferred: Conversation = {
      ...updatedRoom, members: [{ ...mine, role: "admin" }, { ...member, role: "owner" }],
    };
    fetcher.mockResolvedValueOnce(Response.json({ conversation: updatedRoom }))
      .mockResolvedValueOnce(Response.json({ member: admin }))
      .mockResolvedValueOnce(Response.json({ conversation: transferred }));
    await expect(chat().updateConversation(id, body)).resolves.toEqual(updatedRoom);
    expect(currentRoom()).toMatchObject(body);
    await chat().updateMemberRole(id, member.actor_id, "admin");
    expect(currentRoom().members).toEqual([mine, admin]);
    await expect(chat().transferOwner(id, admin.actor_id)).resolves.toEqual(transferred);
    expect(currentRoom().members).toEqual(transferred.members);
    expect(fetcher.mock.calls.map(([url, options]) => [url, options.method, JSON.parse(String(options.body))])).toEqual([
      [path, "PATCH", body],
      [path + "/members/" + member.actor_id + "/role", "PATCH", { role: "admin" }],
      [path + "/transfer-owner", "POST", { new_owner_id: member.actor_id }],
    ]);
  });

  it("marks a disbanded room and accepts the authoritative timestamp from WS", async () => {
    fetcher.mockResolvedValueOnce(ok());
    await chat().disbandGroup(id);
    expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({ method: "DELETE" }));
    expect(currentRoom().disbanded_at).toBeTruthy();
    broadcast({ ...room, disbanded_at: later });
    expect(currentRoom().disbanded_at).toBe(later);
    expect(chat().activeId).toBe(id);
  });

  it("removes a group only on successful leave and ignores stale broadcasts and lists", async () => {
    const list = deferred<Response>();
    fetcher.mockResolvedValueOnce(failure("conflict", 409)).mockReturnValueOnce(list.promise).mockResolvedValueOnce(ok());
    await expect(chat().leaveGroup(id)).rejects.toMatchObject({ status: 409 });
    expect(chat().activeId).toBe(id);
    const loading = chat().loadConversations();
    await chat().leaveGroup(id);
    expect(fetcher).toHaveBeenLastCalledWith(path + "/leave", expect.objectContaining({ method: "POST" }));
    list.resolve(Response.json({ conversations: [room, otherRoom] }));
    await loading;
    broadcast(room);
    expect(chat()).toMatchObject({ activeId: null, conversations: [otherRoom], loading: false });
  });
});
