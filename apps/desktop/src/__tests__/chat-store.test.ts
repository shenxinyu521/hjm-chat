import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClientToServerFrameSchema, ServerToClientFrameSchema, type Conversation, type Message, type ServerToClientFrame,
} from "@hjm/protocol";
import wire from "../../../../contracts/examples/wire.json";
import { WsClient } from "../api/wsClient";
import { api } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { latestSeq, rowKey, unread } from "../stores/timeline";

const examples = wire.ServerToClient.map((item) => ServerToClientFrameSchema.parse(item));
function example<K extends ServerToClientFrame["type"]>(type: K) {
  const frame = examples.find((value): value is Extract<ServerToClientFrame, { type: K }> => value.type === type);
  if (!frame) throw new Error("Missing contract example " + type);
  return frame;
}
const { user } = example("auth.ok").payload;
const { approval } = example("approval.updated").payload;
const { message } = example("message.created").payload;
const id = message.conversation_id;
const ts = message.created_at;
const room: Conversation = {
  id, kind: "group", title: "讨论", avatar_url: "", direct_key: null, created_by: user.id,
  last_seq: 0, last_message_at: null, created_at: ts, updated_at: ts, members: [{
    conversation_id: id, actor_id: user.id, actor_kind: "human", role: "owner",
    agent_context_policy: "mention_only", last_read_seq: 0, joined_at: ts,
  }],
};

function row(seq: number): Message {
  return { ...message, seq, id: crypto.randomUUID(), client_msg_id: "other-" + seq };
}

const store = useChatStore.getState;
const messages = () => store().timelines[id]?.messages ?? [];

beforeEach(() => {
  useChatStore.setState({ userId: user.id, activeId: id, conversations: [room] });
});

afterEach(() => {
  store().reset();
  vi.useRealTimers();
});

describe("ordered conversation timeline", () => {
  it.each(["ack", "created"])("merges optimistic send when %s arrives first, retaining a stable React key", (first) => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    store().send(id, "hello");
    const pending = messages()[0]!;
    expect(pending.delivery).toBe("pending");
    expect(latestSeq(messages())).toBe(0);
    expect(pending.client_msg_id).toMatch(/^[\da-f-]{36}$/);
    const clientId = pending.client_msg_id!;
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "message.send", req_id: clientId, payload: expect.objectContaining({ client_msg_id: clientId }),
    }));
    const ack = example("message.ack");
    const ackFrame = { ...ack, payload: { ...ack.payload, client_msg_id: clientId } };
    const created = { ...message, client_msg_id: clientId };
    if (first === "ack") store().receive(ackFrame);
    else store().receive({ type: "message.created", payload: { message: created }, ts });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]?.delivery).toBeUndefined();
    expect(rowKey(messages()[0]!)).toBe(rowKey(pending));
    store().receive({ type: "message.created", payload: { message: created }, ts });
    store().receive(ackFrame);
    store().receive({ type: "message.created", payload: { message: created }, ts });
    expect(messages()).toEqual([created]);
    expect(store().conversations[0]?.last_seq).toBe(1);
  });

  it.each(["ack", "created"])("preserves the draft key and server content on a null client id, %s first", (first) => {
    vi.spyOn(socket, "send").mockReturnValue(true);
    store().send(id, "local content");
    const pending = messages()[0]!;
    const ack = example("message.ack");
    const receipt = { ...ack, payload: { ...ack.payload, client_msg_id: pending.client_msg_id! } };
    const echo = { ...message, client_msg_id: null };
    const broadcast = () => store().receive({ type: "message.created", payload: { message: echo }, ts });
    if (first === "ack") store().receive(receipt);
    else broadcast();
    store().receive(receipt);
    broadcast();
    expect(messages()).toEqual([{ ...echo, client_msg_id: pending.client_msg_id }]);
    expect(rowKey(messages()[0]!)).toBe(rowKey(pending));
  });

  it("times out, keeps the same idempotency key and correlates send errors", () => {
    vi.useFakeTimers();
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    store().send(id, "slow");
    const clientId = messages()[0]!.client_msg_id!;
    vi.advanceTimersByTime(12_000);
    expect(messages()[0]?.delivery).toBe("failed");
    store().retry(id, clientId);
    store().retry(id, clientId);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
    expect(messages()).toHaveLength(1);
    store().receive({ type: "error", req_id: clientId, payload: { code: "forbidden", message: "无权发送" }, ts });
    expect(messages()[0]).toMatchObject({ delivery: "failed", failure: "无权发送" });
    store().receive({ type: "message.created", payload: { message: { ...message, client_msg_id: clientId } }, ts });
    expect(messages()[0]?.delivery).toBeUndefined();
    expect(messages()).toHaveLength(1);
  });

  it("scopes equal client ids by actor and merges overlapping, out-of-order sync pages", () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    const second = { ...row(2), sender_id: approval.agent_id, client_msg_id: message.client_msg_id };
    const third = row(3);
    store().receive(example("message.created"));
    store().resume();
    expect(send).toHaveBeenCalledWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 1, limit: 100 },
    });
    store().receive({ type: "message.created", payload: { message: third }, ts });
    store().receive({ type: "conversation.sync.result", ts, payload: {
      conversation_id: id, messages: [second, message], has_more: true,
    } });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      payload: { conversation_id: id, after_seq: 2, limit: 100 },
    }));
    store().receive({ type: "conversation.sync.result", ts, payload: {
      conversation_id: id, messages: [third, second], has_more: false,
    } });
    expect(messages()).toEqual([message, second, third]);
    expect(unread(store().conversations[0]!, user.id)).toBe(3);
    store().markRead(id);
    store().receive(example("conversation.read.updated"));
    expect(unread(store().conversations[0]!, user.id)).toBe(0);
  });

  it("uses before_seq for history and preserves simultaneous arrivals", async () => {
    const request = vi.spyOn(api, "request").mockResolvedValueOnce({ messages: [row(2)], has_more: true })
      .mockResolvedValueOnce({ messages: [message], has_more: false });
    await store().loadMessages(id);
    const earlier = store().loadMessages(id, true);
    store().receive({ type: "message.created", payload: { message: row(3) }, ts });
    await earlier;
    expect(request).toHaveBeenLastCalledWith("listMessages", { path: { id }, query: { before_seq: 2, limit: 40 } });
    expect(messages().map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(store().timelines[id]?.hasMore).toBe(false);
  });

  it.each(["final", "failed"] as const)("appends markdown and upserts by block id, then freezes %s streams", (status) => {
    const other = row(1);
    store().receive({ type: "message.created", payload: { message: other }, ts });
    const start = example("message.stream.start");
    store().receive(start);
    const delta = example("message.stream.delta");
    if (delta.payload.op !== "append_markdown") throw new Error("Expected append example");
    store().receive(delta);
    store().receive({ ...delta, payload: { ...delta.payload, delta: "，世界" } });
    const upsert = examples.find((e) => e.type === "message.stream.delta" && e.payload.op === "upsert_block");
    if (upsert?.type !== "message.stream.delta" || upsert.payload.op !== "upsert_block") throw new Error("Expected upsert example");
    store().receive(upsert);
    const block = { id: upsert.payload.block_id, type: "thinking" as const, summary: "替换内容" };
    store().receive({ ...upsert, payload: { ...upsert.payload, block } });
    store().receive(start);
    expect(messages()[0]).toBe(other);
    expect(messages()[1]).toMatchObject({
      status: "streaming", plain_text: "你好，世界",
      blocks: [{ type: "markdown", text: "你好，世界", id: "blk_3" }, block],
    });
    const end = example("message.stream.end");
    store().receive({ ...end, payload: { ...end.payload, status } });
    const final = messages()[1];
    store().receive(delta);
    store().receive(start);
    store().receive(end);
    expect(messages()).toHaveLength(2);
    expect(messages()[1]).toBe(final);
    expect(final).toMatchObject({ status, blocks: end.payload.blocks, plain_text: end.payload.plain_text });
  });

  it("updates just the matching approval and resists stale snapshot rollback", () => {
    const original = { ...message, blocks: [
      ...message.blocks, { type: "action_card" as const, id: "action", title: "审批", approval_id: approval.id,
        status: "pending" as const, risk_level: "high" as const },
    ] };
    const next = row(2);
    store().receive({ type: "message.created", ts, payload: { message: original } });
    store().receive({ type: "message.created", ts, payload: { message: next } });
    store().receive(example("approval.updated"));
    expect(messages()[0]?.blocks[1]).toMatchObject({ status: "approved" });
    expect(messages()[0]?.blocks[0]).toBe(original.blocks[0]);
    expect(messages()[1]).toBe(next);
    store().receive({ type: "conversation.sync.result", ts, payload: {
      conversation_id: id, messages: [original], has_more: false,
    } });
    expect(messages()[0]?.blocks[1]).toMatchObject({ status: "approved" });
  });

  it("retains the terminal approval when an older stream snapshot arrives after the decision", () => {
    const start = example("message.stream.start");
    const end = example("message.stream.end");
    const card = { type: "action_card" as const, id: "action", title: "审批", approval_id: approval.id,
      status: "pending" as const, risk_level: "high" as const };
    store().receive(start);
    store().receive({ type: "approval.updated", ts, payload: { approval: {
      ...approval, message_id: start.payload.message_id, conversation_id: start.payload.conversation_id,
    } } });
    store().receive({ type: "message.stream.delta", ts, payload: {
      message_id: start.payload.message_id, conversation_id: start.payload.conversation_id,
      op: "upsert_block", block_id: card.id, block: card,
    } });
    expect(messages()[0]?.blocks[0]).toMatchObject({ status: "approved" });
    store().receive({ ...end, payload: { ...end.payload, blocks: [card] } });
    expect(messages()[0]).toMatchObject({ status: "final", blocks: [{ status: "approved" }] });
  });

  it("rechecks an existing card approved by a peer while offline, even above the newest page", async () => {
    const pending = { ...message, sender_kind: "agent" as const, sender_id: approval.agent_id, blocks: [{
      type: "action_card" as const, id: "card", approval_id: approval.id, title: approval.title,
      status: "pending" as const, risk_level: "high" as const,
    }] };
    store().receive({ type: "message.created", ts, payload: { message: pending } });
    store().receive({ type: "message.created", ts, payload: { message: row(112) } });
    const request = vi.spyOn(api, "request").mockResolvedValueOnce({
      messages: [{ ...pending, blocks: pending.blocks.map((b) => ({ ...b, status: "approved" as const })) }], has_more: true,
    });
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    store().resume();
    expect(send).toHaveBeenCalledWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 112, limit: 100 },
    });
    expect(request).toHaveBeenCalledWith("listMessages", { path: { id }, query: { after_seq: 0, limit: 1 } });
    await vi.waitFor(() => expect(messages()[0]?.blocks[0]).toMatchObject({ status: "approved" }));
    expect(latestSeq(messages())).toBe(112);
  });

  it("resolves a missed approval decision on a conflict without resubmitting or changing rooms", async () => {
    const card = { type: "action_card" as const, id: "action", title: "审批", approval_id: approval.id,
      status: "pending" as const, risk_level: "high" as const };
    const initial = { ...message, sender_kind: "agent" as const, sender_id: approval.agent_id, blocks: [card] };
    store().receive({ type: "message.created", ts, payload: { message: initial } });
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    const request = vi.spyOn(api, "request").mockResolvedValueOnce({
      messages: [{ ...initial, blocks: [{ ...card, status: "rejected" as const }] }], has_more: false,
    });
    await store().decide(approval.id, "approved");
    const other = crypto.randomUUID();
    useChatStore.setState({ activeId: other });
    store().receive({ type: "error", ts, req_id: send.mock.calls[0]![0].req_id,
      payload: { code: "approval_already_decided", message: "Approval was already decided" } });
    await vi.waitFor(() => expect(messages()[0]?.blocks[0]).toMatchObject({ status: "rejected" }));
    expect(send).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledExactlyOnceWith("listMessages", { path: { id }, query: { after_seq: 0, limit: 1 } });
    expect(store().activeId).toBe(other);
  });

  it("waits for initial history before syncing and repairs a gap preceding a new live message", async () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    vi.spyOn(api, "request").mockResolvedValueOnce({ messages: [row(202)], has_more: true });
    const loading = store().loadMessages(id);
    store().resume();
    expect(send).not.toHaveBeenCalled();
    await loading;
    expect(send).toHaveBeenCalledWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 202, limit: 100 },
    });
    send.mockClear();
    store().receive({ type: "message.created", ts, payload: { message: row(205) } });
    expect(send).toHaveBeenCalledWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 202, limit: 100 },
    });
  });

  it("repairs the interval between a stale initial HTTP snapshot and a concurrent live event", async () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    vi.spyOn(api, "request").mockResolvedValueOnce({ messages: [message], has_more: false });
    const loading = store().loadMessages(id);
    store().receive({ type: "message.created", ts, payload: { message: row(4) } });
    await loading;
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "conversation.sync", payload: { conversation_id: id, after_seq: 1, limit: 100 },
    });
    store().receive({ type: "conversation.sync.result", ts, payload: {
      conversation_id: id, messages: [row(2), row(3)], has_more: false,
    } });
    expect(messages().map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it("expires typing four seconds after the latest update and tracks presence by kind", () => {
    vi.useFakeTimers();
    const actor = { actor_id: approval.agent_id, actor_kind: "agent" as const };
    store().receive({ type: "presence.updated", ts, payload: { ...actor, online: true } });
    expect(store().onlineAgents.has(actor.actor_id)).toBe(true);
    expect(store().onlineUsers.has(actor.actor_id)).toBe(false);
    const typing = () => store().receive({ type: "typing.updated", ts, payload: { ...actor, conversation_id: id, is_typing: true } });
    typing();
    vi.advanceTimersByTime(3000);
    typing();
    vi.advanceTimersByTime(3999);
    expect(store().typing[id]).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(store().typing[id]).toEqual([]);
  });
});

class TestSocket {
  static OPEN = 1;
  static connections: TestSocket[] = [];
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  onerror?: () => void;
  send = vi.fn<(body: string) => void>();
  close = vi.fn();
  constructor(readonly url: string) { TestSocket.connections.push(this); }
  deliver(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

describe("client websocket", () => {
  const handlers = () => ({
    token: () => "test-access", renew: vi.fn().mockResolvedValue(null),
    onFrame: vi.fn(), onStatus: vi.fn(), onResume: vi.fn(),
  });
  let client: WsClient;
  beforeEach(() => {
    TestSocket.connections = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", TestSocket);
    vi.stubGlobal("location", new URL("https://chat.example.org:8443/path"));
  });
  afterEach(() => client.disconnect());

  it("authenticates first, rejects bad frames and waits for auth.ok before dispatching live events", () => {
    const events = handlers();
    client = new WsClient(events);
    client.connect();
    const peer = TestSocket.connections[0]!;
    expect(peer.url).toBe("wss://chat.example.org:8443/ws/client");
    expect(client.send({ type: "ping", payload: {} })).toBe(false);
    peer.onopen?.();
    expect(ClientToServerFrameSchema.parse(JSON.parse(peer.send.mock.calls[0]![0])))
      .toMatchObject({ type: "auth", payload: { access_token: "test-access" } });
    peer.deliver(example("message.created"));
    peer.deliver({ type: "auth.ok", payload: { user } });
    peer.onmessage?.({ data: "invalid JSON" });
    expect(events.onFrame).not.toHaveBeenCalled();
    peer.deliver(example("auth.ok"));
    expect(events.onStatus).toHaveBeenLastCalledWith("connected");
    expect(events.onResume).toHaveBeenCalledOnce();
    peer.deliver({ ...example("message.created"), payload: { message: { ...message, seq: -1 } } });
    peer.deliver(example("message.created"));
    expect(events.onFrame).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(24_999);
    expect(peer.send).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(JSON.parse(peer.send.mock.calls[1]![0]).type).toBe("ping");
    peer.deliver(example("pong"));
    vi.advanceTimersByTime(59_999);
    expect(peer.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(events.onStatus).toHaveBeenLastCalledWith("reconnecting");
    vi.advanceTimersByTime(1000);
    const next = TestSocket.connections[1]!;
    next.onopen?.();
    next.deliver(example("auth.ok"));
    expect(events.onResume).toHaveBeenCalledTimes(2);
    peer.onclose?.({ code: 1006 });
    expect(events.onStatus).toHaveBeenLastCalledWith("connected");
  });

  it("renews an expired socket once and authenticates its replacement with the rotated access token", async () => {
    const events = handlers();
    events.renew.mockImplementation(async () => { events.token = () => "updated"; });
    client = new WsClient(events);
    client.connect();
    const peer = TestSocket.connections[0]!;
    peer.onopen?.();
    peer.deliver({ type: "error", ts, payload: { code: "unauthorized", message: "expired" } });
    peer.onclose?.({ code: 1008 });
    expect(events.renew).toHaveBeenCalledExactlyOnceWith("test-access");
    await vi.advanceTimersByTimeAsync(1000);
    const next = TestSocket.connections[1]!;
    next.onopen?.();
    expect(JSON.parse(next.send.mock.calls[0]![0])).toMatchObject({ type: "auth", payload: { access_token: "updated" } });
    next.deliver(example("auth.ok"));
    expect(events.onResume).toHaveBeenCalledOnce();
  });

  it("connects to native cloud endpoint, caps exponential backoff, and cancels timers offline or after logout", async () => {
    vi.stubGlobal("isTauri", true);
    const events = handlers();
    client = new WsClient(events);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(TestSocket.connections[0]?.url).toBe("wss://chat.sunwell.best/ws/client");
    for (const ms of [1000, 2000, 4000, 8000, 15000, 15000]) {
      const count = TestSocket.connections.length;
      TestSocket.connections.at(-1)?.onclose?.({ code: 1006 });
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(TestSocket.connections).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(TestSocket.connections).toHaveLength(count + 1);
    }
    window.dispatchEvent(new Event("offline"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.onStatus).toHaveBeenLastCalledWith("offline");
    expect(TestSocket.connections).toHaveLength(7);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(TestSocket.connections).toHaveLength(8);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(TestSocket.connections).toHaveLength(8);
  });
});
