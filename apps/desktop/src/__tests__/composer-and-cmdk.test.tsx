import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Conversation, ConversationMember, PublicUser, User } from "@hjm/protocol";
import { Composer } from "../components/chat/Composer";
import { MessageList } from "../components/chat/MessageList";
import { AppShell } from "../components/layout/AppShell";
import { useAuthStore } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { useSocialStore } from "../stores/socialStore";
import { emptyTimeline } from "../stores/timeline";
import { useUIStore } from "../stores/uiStore";
import { useAppearanceStore } from "../lib/appearance";

const ts = "2026-12-29T14:50:00Z";
const me: User = {
  id: crypto.randomUUID(), chat_no: "100001", username: "myname", email: "me@example.com", display_name: "小林", avatar_url: "",
  role: "member", status: "active", created_at: ts, updated_at: ts,
};
const friend: PublicUser = { id: crypto.randomUUID(), chat_no: "100002", username: "maya", display_name: "林川", avatar_url: "" };
const agent: Agent = {
  id: crypto.randomUUID(), owner_user_id: me.id, handle: "ops-agent", display_name: "运维助手",
  description: "检查服务状态", mode: "reverse_ws", status: "active", avatar_url: "", last_seen_at: null,
  created_at: ts, updated_at: ts, token_prefix: "hjm_ag_demo",
  capabilities: { commands: [{ name: "status", description: "查看状态" }, { name: "logs", description: "调阅日志" }] },
};

function room(kind: Conversation["kind"]): Conversation {
  const id = crypto.randomUUID();
  const actors = kind === "dm" ? [me.id, friend.id] : kind === "agent_dm" ? [me.id, agent.id] : [me.id, friend.id, agent.id];
  return {
    id, kind, direct_key: kind === "group" ? null : kind + ":" + actors.join(":"),
    title: kind === "group" ? "项目讨论" : "", avatar_url: "", created_by: me.id,
    created_at: ts, updated_at: ts, last_seq: 0, last_message_at: null,
    members: actors.map((actor_id): ConversationMember => ({
      conversation_id: id, actor_id, actor_kind: actor_id === agent.id ? "agent" : "human",
      role: actor_id === me.id ? "owner" : "member", agent_context_policy: "mention_only", last_read_seq: 0, joined_at: ts,
    })),
  };
}
const dm = room("dm");
const group = room("group");
const bot = room("agent_dm");
const input = () => screen.getByRole("textbox", { name: "消息" });

beforeEach(() => {
  useAuthStore.setState({
    session: { user: me, access_token: "test-access", refresh_token: "test-refresh", expires_at: ts },
    phase: "authenticated",
  });
  useSocialStore.setState({ friends: [friend], agents: [agent] });
  const conversations = [dm, group, bot];
  useChatStore.setState({
    userId: me.id, conversations, activeId: dm.id, connection: "connected",
    timelines: Object.fromEntries(conversations.map((item) => [item.id, { ...emptyTimeline, initialized: true }])),
    onlineUsers: new Set([me.id, friend.id]), onlineAgents: new Set([agent.id]),
  });
  useAppearanceStore.setState({ preference: "system" });
  vi.spyOn(socket, "send").mockReturnValue(true);
});
afterEach(() => {
  useChatStore.getState().reset();
  useUIStore.getState().reset();
  useSocialStore.getState().reset();
  useAuthStore.setState({ session: null, phase: "guest" });
});

describe("composer", () => {
  it("lists only conversation members and inserts the selected @handle via the keyboard", async () => {
    const user = userEvent.setup();
    render(<Composer conversation={group} />);
    await user.type(input(), "请 @");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByRole("option", { name: /小林/ })).toBeNull();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(input()).toHaveValue("请 @ops-agent ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(useChatStore.getState().timelines[group.id]?.messages).toHaveLength(0);
  });

  it("suggests declared commands, handles escape and wraps selection from the top", async () => {
    const user = userEvent.setup();
    render(<Composer conversation={bot} />);
    await user.type(input(), "/");
    expect(screen.getByRole("option", { name: /status/ })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.clear(input());
    await user.type(input(), "/");
    await user.keyboard("{ArrowUp}{Enter}");
    expect(input()).toHaveValue("/logs ");
  });

  it("routes a mention-only group's slash command to the chosen agent", async () => {
    const user = userEvent.setup();
    render(<Composer conversation={group} />);
    await user.type(input(), "/sta");
    await user.click(screen.getByRole("option", { name: /status/ }));
    expect(input()).toHaveValue("@ops-agent /status ");
  });

  it("does not send during IME composition or Shift+Enter, then sends on Enter", async () => {
    const user = userEvent.setup();
    render(<Composer conversation={dm} />);
    await user.type(input(), "第一行");
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(input()).toHaveValue("第一行");
    await user.keyboard("{Shift>}{Enter}{/Shift}第二行{Enter}");
    expect(input()).toHaveValue("");
    expect(useChatStore.getState().timelines[dm.id]?.messages[0]?.plain_text).toBe("第一行\n第二行");
  });
});

describe("workspace shortcuts, permissions and scrolling", () => {
  it("opens with ⌘K, jumps to the selected room and supports Ctrl+K theme changes", async () => {
    const user = userEvent.setup();
    render(<AppShell user={me} />);
    await user.keyboard("{Meta>}k{/Meta}");
    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    expect(within(dialog).getByRole("combobox")).toHaveFocus();
    await user.keyboard("讨论{Enter}");
    expect(useChatStore.getState().activeId).toBe(group.id);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "项目讨论", level: 1 })).toBeVisible();
    await user.keyboard("{Control>}k{/Control}Dark{Enter}");
    expect(useAppearanceStore.getState().preference).toBe("dark");
  });

  it("keeps a human DM free of agent chrome and hides governance from members", async () => {
    const user = userEvent.setup();
    render(<AppShell user={me} />);
    for (const pane of [screen.getByRole("main"), screen.getByRole("complementary", { name: "详情面板" })]) {
      expect(pane).not.toHaveTextContent(/agent|上下文授权|可用指令/i);
    }
    expect(screen.queryByLabelText("选择指令")).toBeNull();
    expect(screen.queryByText("治理后台")).toBeNull();
    await user.type(input(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Meta>}k{/Meta}");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("治理后台");
    await user.keyboard("{Escape}");
    await user.click(screen.getByLabelText("收起会话详情"));
    expect(screen.queryByLabelText("详情面板")).toBeNull();
    await user.click(screen.getByLabelText("查看会话详情"));
    expect(screen.getByLabelText("详情面板")).toBeVisible();
  });

  it("defers reads while a dialog covers the current chat, then marks the visible tail once", async () => {
    const user = userEvent.setup();
    render(<AppShell user={me} />);
    await user.keyboard("{Meta>}k{/Meta}");
    const message = {
      id: crypto.randomUUID(), conversation_id: dm.id, sender_kind: "human" as const, sender_id: friend.id,
      seq: 1, client_msg_id: "friend-1", reply_to_message_id: null, status: "final" as const, plain_text: "新消息",
      created_at: ts, updated_at: ts, blocks: [{ type: "markdown" as const, id: "text", text: "新消息" }],
    };
    act(() => useChatStore.getState().receive({ type: "message.created", ts, payload: { message } }));
    fireEvent.scroll(screen.getByRole("region", { name: "消息记录" }));
    expect(screen.getByLabelText("1 条未读")).toBeInTheDocument();
    expect(socket.send).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(socket.send).toHaveBeenCalledExactlyOnceWith({
      type: "conversation.read", payload: { conversation_id: dm.id, read_seq: 1 },
    });
    expect(screen.queryByLabelText("1 条未读")).toBeNull();
  });

  it("respects the strict 80px threshold and preserves an expanded block during streaming", async () => {
    const user = userEvent.setup();
    render(<MessageList conversation={group} />);
    const view = screen.getByRole("region", { name: "消息记录" });
    Object.defineProperties(view, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    view.scrollTop = 520;
    fireEvent.scroll(view);
    const stream = { conversation_id: group.id, message_id: crypto.randomUUID() };
    const { receive } = useChatStore.getState();
    act(() => {
      receive({ type: "message.stream.start", ts, payload: { ...stream, seq: 1, sender_id: agent.id, sender_kind: "agent" } });
      receive({ type: "message.stream.delta", ts, payload: { ...stream, op: "upsert_block", block_id: "a",
        block: { type: "thinking", id: "a", summary: "展开步骤", steps: ["读取文件"] } } });
    });
    await user.click(screen.getByText("展开步骤"));
    const step = screen.getByText("读取文件");
    const append = () => act(() => receive({ type: "message.stream.delta", ts,
      payload: { ...stream, op: "append_markdown", block_id: "body", delta: "ok" } }));
    append();
    expect(screen.getByText("读取文件")).toBe(step);
    expect(view.scrollTop).toBe(520);
    expect(screen.getByText("回到底部")).toBeVisible();
    view.scrollTop = 521;
    fireEvent.scroll(view);
    append();
    expect(view.scrollTop).toBe(1000);
    expect(screen.queryByText("回到底部")).toBeNull();
  });

  it("hides Agent Center in 1.0 pure-IM mode by default and shows a newly rotated Agent token when enabled", async () => {
    const user = userEvent.setup();
    const token = "hjm_ag_demo_once";
    const fetch = vi.fn(async (url: string) => url.endsWith("rotate-token")
      ? Response.json({ agent, token })
      : url.endsWith("sessions")
        ? Response.json({ sessions: [] })
        : Response.json({ agents: [agent] }));
    vi.stubGlobal("fetch", fetch);
    render(<AppShell user={me} />);
    expect(screen.queryByRole("button", { name: "Agent 中心" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("switch", { name: "启用 Agent 扩展" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Agent 中心" }));
    await user.click(screen.getByText("轮换 Token"));
    await user.click(screen.getByText("确认轮换"));
    expect(await screen.findByText(token)).toBeVisible();
    expect(screen.getByText(/关闭后不会再次显示/)).toBeVisible();
    expect(JSON.stringify(localStorage)).not.toContain(token);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(useSocialStore.getState().secret).toBeNull());
    await user.click(screen.getByRole("button", { name: "Agent 中心" }));
    await screen.findByText("轮换 Token");
    expect(screen.queryByText(token)).toBeNull();
  });
});
