import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, ConversationMember, Message, PublicUser, User } from "@hjm/protocol";
import { MessageList } from "../components/chat/MessageList";
import { AppShell } from "../components/layout/AppShell";
import * as platform from "../lib/platform";
import { api, useAuthStore } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { useSearchStore } from "../stores/searchStore";
import { useSocialStore } from "../stores/socialStore";
import { emptyTimeline } from "../stores/timeline";
import { useUIStore } from "../stores/uiStore";

const ts = "2026-12-30T09:00:00Z";
const me: User = {
  id: crypto.randomUUID(), chat_no: "100001", username: "nice_user", email: "nice@example.com",
  display_name: "陈一", avatar_url: "", role: "owner", status: "active", created_at: ts, updated_at: ts,
};
const friend: PublicUser = {
  id: crypto.randomUUID(), chat_no: "100002", username: "linchuan", display_name: "林川", avatar_url: "",
};

function makeRoom(kind: "dm" | "group", title = "", lastSeq = 0, readSeq = 0, muted = false): Conversation {
  const id = crypto.randomUUID();
  const members: ConversationMember[] = [
    {
      conversation_id: id, actor_id: me.id, actor_kind: "human", role: "owner",
      agent_context_policy: "mention_only", last_read_seq: readSeq, is_muted: muted, joined_at: ts,
    },
    {
      conversation_id: id, actor_id: friend.id, actor_kind: "human", role: "member",
      agent_context_policy: "mention_only", last_read_seq: 0, joined_at: ts,
    },
  ];
  return {
    id, kind, direct_key: kind === "dm" ? `dm:${me.id}:${friend.id}` : null,
    title, avatar_url: "", created_by: me.id, created_at: ts, updated_at: ts,
    last_seq: lastSeq, last_message_at: lastSeq > 0 ? ts : null, members,
  };
}

function makeMessage(conversationId: string, seq: number, text: string, senderId = friend.id): Message {
  return {
    id: crypto.randomUUID(), conversation_id: conversationId, seq,
    sender_kind: "human", sender_id: senderId, client_msg_id: "m-" + seq,
    reply_to_message_id: null, status: "final", plain_text: text,
    blocks: [{ type: "markdown", id: "md", text }], created_at: ts, updated_at: ts,
  };
}

let dm: Conversation;
let group: Conversation;

beforeEach(() => {
  localStorage.clear();
  dm = makeRoom("dm", "", 3, 1, false);
  group = makeRoom("group", "产品评审群", 10, 5, true);
  useAuthStore.setState({
    session: { user: me, access_token: "test-access", refresh_token: "test-refresh", expires_at: ts },
    phase: "authenticated",
  });
  useSocialStore.setState({ friends: [friend], agents: [] });
  useChatStore.setState({
    userId: me.id,
    conversations: [dm, group],
    activeId: dm.id,
    connection: "connected",
    timelines: {
      [dm.id]: { ...emptyTimeline, initialized: true },
      [group.id]: { ...emptyTimeline, initialized: true },
    },
    onlineUsers: new Set([me.id, friend.id]),
    onlineAgents: new Set(),
  });
  useUIStore.getState().reset();
  useSearchStore.getState().clear();
  vi.spyOn(socket, "send").mockReturnValue(true);
});

afterEach(() => {
  useChatStore.getState().reset();
  useUIStore.getState().reset();
  useSocialStore.getState().reset();
  useSearchStore.getState().clear();
  useAuthStore.setState({ session: null, phase: "guest" });
  vi.useRealTimers();
});

describe("v0.3 Stage 2 UI & native integration", () => {
  it("searches messages in CommandPalette, highlights matches, switches scope, and jumps to target seq", async () => {
    const user = userEvent.setup();
    const hitMsg = makeMessage(
      group.id, 42,
      "这是一段很长的讨论记录用来验证中文宽字符摘要自动居中截断，确保后半段的本周产品评审结论：发布 v0.3 检索与虚拟列表能够高亮可见",
    );
    const hitMsg2 = makeMessage(group.id, 18, "补充一条产品评审待办事项");
    const request = vi.spyOn(api, "request").mockImplementation(async (op, opts) => {
      if (op === "searchMessages") {
        const query = (opts as { query?: { offset?: number } } | undefined)?.query;
        if (query?.offset === 1) {
          return {
            hits: [{
              message_id: hitMsg2.id, conversation_id: group.id, seq: hitMsg2.seq,
              sender_kind: "human", sender_id: friend.id, plain_text: hitMsg2.plain_text, created_at: ts,
            }],
            total: 2, has_more: false,
          } as never;
        }
        return {
          hits: [{
            message_id: hitMsg.id, conversation_id: group.id, seq: hitMsg.seq,
            sender_kind: "human", sender_id: friend.id, plain_text: hitMsg.plain_text, created_at: ts,
          }],
          total: 2, has_more: true,
        } as never;
      }
      if (op === "listMessages") {
        return { messages: [hitMsg], has_more: false } as never;
      }
      return { conversations: [dm, group] } as never;
    });

    render(<AppShell user={me} />);
    await user.keyboard("{Meta>}k{/Meta}");
    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    await user.type(within(dialog).getByRole("combobox"), "评审结论");

    await waitFor(() => expect(within(dialog).getByText("命中 2 条消息")).toBeVisible());
    const mark = dialog.querySelector("mark.search-mark");
    expect(mark).toHaveTextContent("评审结论");
    expect(dialog.querySelector(".command-hit-snippet")?.textContent).toMatch(/^….*评审结论/);

    // Switch scope to current conversation and verify conversation_id is passed
    await user.click(within(dialog).getByRole("tab", { name: /当前 · 林川/ }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("searchMessages", expect.objectContaining({
      query: expect.objectContaining({ q: "评审结论", conversation_id: dm.id }),
    })));

    // Switch back to all and load more hits
    await user.click(within(dialog).getByRole("tab", { name: "全部会话" }));
    await waitFor(() => expect(within(dialog).getByText(/加载更多消息/)).toBeVisible());
    await user.click(within(dialog).getByText(/加载更多消息/));
    await waitFor(() => expect(within(dialog).getByText(/待办事项/)).toBeVisible());

    // Click the first hit to close palette, switch room, fetch history window and highlight
    await user.click(within(dialog).getByRole("option", { name: /发布 v0\.3/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(useChatStore.getState().activeId).toBe(group.id));
    await waitFor(() => expect(useChatStore.getState().highlightedMessageId).toBe(hitMsg.id));
    const messageRegion = screen.getByRole("region", { name: "消息记录" });
    expect(within(messageRegion).getByText(/发布 v0\.3 检索与虚拟列表/)).toBeVisible();
    expect(messageRegion.querySelector(`[data-message="${hitMsg.id}"]`)).toHaveAttribute("data-highlight", "true");
  });

  it("virtualizes long message timelines and highlights jumped historical messages", async () => {
    const bigRoom = makeRoom("group", "千条大群", 300, 300, false);
    const messages = Array.from({ length: 300 }, (_, i) => makeMessage(bigRoom.id, i + 1, `第 ${i + 1} 条历史消息`));
    useChatStore.setState({
      conversations: [bigRoom],
      activeId: bigRoom.id,
      timelines: { [bigRoom.id]: { ...emptyTimeline, initialized: true, messages } },
    });

    render(<MessageList conversation={bigRoom} />);
    const view = screen.getByRole("region", { name: "消息记录" });
    Object.defineProperty(view, "clientHeight", { value: 480, configurable: true });
    Object.defineProperty(view, "scrollHeight", { value: 300 * 78, configurable: true });
    fireEvent.scroll(view);

    // Virtual list should mount only visible slice + overscan, far below 300
    const mountedRows = view.querySelectorAll(".virtual-row");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(60);

    // Jump to an early message via store highlight
    const target = messages[14]!;
    act(() => {
      useChatStore.getState().setHighlightedMessage(target.id);
    });
    await waitFor(() => {
      const targetEl = view.querySelector(`[data-message="${target.id}"]`);
      expect(targetEl).not.toBeNull();
      expect(targetEl).toHaveAttribute("data-highlight", "true");
    });
  });

  it("syncs unread Dock badge excluding muted rooms, handles native actions, and notifies in background", async () => {
    const setBadge = vi.spyOn(platform, "setDockBadge").mockResolvedValue();
    let emitNative: ((action: platform.NativeAction) => void) | undefined;
    vi.spyOn(platform, "onNativeAction").mockImplementation((cb) => {
      emitNative = cb;
      return () => { emitNative = undefined; };
    });
    const notifySpy = vi.spyOn(platform, "notifyMessage").mockResolvedValue(true);
    vi.spyOn(api, "request").mockResolvedValue({ sessions: [] } as never);

    const { unmount } = render(<AppShell user={me} />);
    // dm has 2 unread (unmuted), group has 5 unread (muted) => badge should be 2
    await waitFor(() => expect(setBadge).toHaveBeenCalledWith(2));

    // Native menu actions
    act(() => emitNative?.("toggle-sidebar"));
    expect(useUIStore.getState().sidebarOpen).toBe(false);
    act(() => emitNative?.("open-search"));
    expect(screen.getByRole("dialog", { name: "命令面板" })).toBeVisible();
    act(() => emitNative?.("open-settings"));
    expect(screen.getByRole("dialog", { name: "设置" })).toBeVisible();

    // Background incoming message on unmuted room triggers notifyMessage and click focuses room
    const hiddenGetter = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const incoming = makeMessage(dm.id, 4, "后台收到的重要通知");
    act(() => {
      useChatStore.getState().receive({ type: "message.created", ts, payload: { message: incoming } });
    });
    await waitFor(() => expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({
      title: "林川",
      body: "后台收到的重要通知",
      tag: dm.id,
      onClick: expect.any(Function),
    })));
    const clickCb = notifySpy.mock.calls[0]![0].onClick!;
    act(() => clickCb());
    expect(useChatStore.getState().activeId).toBe(dm.id);
    expect(useUIStore.getState().modal).toBeNull();

    // Muted group incoming message must NOT trigger notification
    const mutedIncoming = makeMessage(group.id, 11, "静音群消息");
    act(() => {
      useChatStore.getState().receive({ type: "message.created", ts, payload: { message: mutedIncoming } });
    });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    hiddenGetter.mockRestore();
    unmount();
    expect(setBadge).toHaveBeenLastCalledWith(0);
  });

  it("manages desktop notification permission and clears local offline cache in SettingsModal", async () => {
    const user = userEvent.setup();
    const requestPermission = vi.spyOn(platform, "requestNotificationPermission").mockResolvedValue("granted");
    vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default", requestPermission }));
    const clearCache = vi.spyOn(useChatStore.getState(), "clearCache").mockResolvedValue();
    vi.spyOn(api, "request").mockResolvedValue({ sessions: [] } as never);

    render(<AppShell user={me} />);
    await user.click(screen.getByRole("button", { name: "设置" }));
    const dialog = screen.getByRole("dialog", { name: "设置" });

    const notifSwitch = within(dialog).getByRole("switch", { name: "桌面消息通知" });
    expect(notifSwitch).toHaveAttribute("aria-checked", "false");
    await user.click(notifSwitch);
    await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
    expect(notifSwitch).toHaveAttribute("aria-checked", "true");

    // Toggle pause off once granted
    await user.click(notifSwitch);
    expect(notifSwitch).toHaveAttribute("aria-checked", "false");
    expect(useUIStore.getState().notificationsEnabled).toBe(false);

    // Clear offline cache
    await user.click(within(dialog).getByRole("button", { name: "清除缓存" }));
    await waitFor(() => expect(clearCache).toHaveBeenCalledWith(me.id));
    expect(within(dialog).getByText("已清除")).toBeVisible();
  });
});
