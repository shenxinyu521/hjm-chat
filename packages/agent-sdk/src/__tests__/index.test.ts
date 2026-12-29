import {
  AgentToServerFrameSchema, parseAgentWsFrame,
  type AgentToServerFrame, type EventMessagePayload, type MessageSendPayload,
} from "@hjm/protocol";
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from "vitest";
import {
  AGENT_WS_PATH, HAP_VERSION, createAgentClient,
  type AgentClient, type AgentClientOptions, type AgentContext, type AgentEventHandlers,
} from "../index.js";

const agentId = "00000000-0000-4000-8000-000000000001";
const conversation = "00000000-0000-4000-8000-000000000002";
const id = "00000000-0000-4000-8000-000000000003";
const ts = "2026-12-29T00:00:00Z";
const token = "hjm_ag_example_only";
const options: AgentClientOptions = { url: "ws://localhost:8080", token };
const message: EventMessagePayload = {
  mentioned: true, context_messages: [],
  message: {
    id, conversation_id: conversation, seq: 1, sender_kind: "human", sender_id: id,
    client_msg_id: "hello", reply_to_message_id: null, status: "final",
    blocks: [{ type: "markdown", id: "m", text: "@ops hello" }],
    plain_text: "@ops hello", created_at: ts, updated_at: ts,
  },
};

class MockWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static sockets: MockWebSocket[] = [];
  readonly url: string;
  readyState = 0;
  sent: AgentToServerFrame[] = [];
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onerror?: () => void;
  onmessage?: (event: { data: unknown }) => void;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.sockets.push(this);
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error("closed");
    this.sent.push(AgentToServerFrameSchema.parse(parseAgentWsFrame(JSON.parse(data))));
  }

  emit(type: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, payload, ts }) });
  }

  welcome() {
    this.open();
    this.emit("agent.welcome", { agent_id: agentId });
  }

  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const latest = () => MockWebSocket.sockets.at(-1)!;
beforeEach(() => {
  vi.useFakeTimers();
  MockWebSocket.sockets.length = 0;
  vi.stubGlobal("WebSocket", MockWebSocket);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("preserves the public HAP v1 types and opens one authenticated socket on demand", async () => {
  const onWelcome = vi.fn();
  const handlers = {
    onWelcome,
    onMessage(event, ctx) {
      expectTypeOf(event).toEqualTypeOf<EventMessagePayload>();
      expectTypeOf(ctx).toEqualTypeOf<AgentContext>();
    },
  } satisfies AgentEventHandlers;
  expectTypeOf(createAgentClient).returns.toEqualTypeOf<AgentClient>();
  expectTypeOf<AgentClient["send"]>().parameter(0).toEqualTypeOf<AgentToServerFrame>();
  expectTypeOf<AgentContext["sendMessage"]>().parameter(0).toEqualTypeOf<MessageSendPayload>();
  expect(HAP_VERSION).toBe(1);
  expect(AGENT_WS_PATH).toBe("/ws/agent");
  const capabilities = { approvals: true, streaming: true };
  const client = createAgentClient({ ...options, capabilities, handlers });
  expect(MockWebSocket.sockets).toHaveLength(0);
  const first = client.connect();
  const second = client.connect();
  const socket = latest();
  expect(MockWebSocket.sockets).toHaveLength(1);
  expect(socket.url).toBe("ws://localhost:8080/ws/agent");
  expect(socket.sent).toEqual([]);
  socket.open();
  expect(socket.sent).toEqual([{ type: "agent.auth", payload: { token }, ts: expect.any(String) }]);
  expect(onWelcome).not.toHaveBeenCalled();
  await expect(client.send({ type: "ping", ts, payload: {} })).rejects.toThrow(/not ready/);
  socket.emit("agent.welcome", { agent_id: agentId });
  await Promise.all([first, second]);
  expect(socket.sent[1]).toMatchObject({ type: "agent.hello", payload: { capabilities } });
  expect(onWelcome).toHaveBeenCalledWith({ agent_id: agentId }, expect.objectContaining({ agentId }));
  await client.connect();
  expect(MockWebSocket.sockets).toHaveLength(1);
  await client.send({ type: "ping", ts, payload: {}, req_id: "ref" });
  expect(socket.sent.at(-1)?.req_id).toBe("ref");
  await client.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("validates every outbound command and dispatches message and approval callbacks", async () => {
  const onMessage = vi.fn();
  const onApprovalDecided = vi.fn();
  const client = createAgentClient({
    url: "https://example.invalid/ws/agent", token, handlers: { onMessage, onApprovalDecided },
  });
  const ready = client.connect();
  const ws = latest();
  expect(ws.url).toBe("wss://example.invalid/ws/agent");
  ws.welcome();
  await ready;
  ws.emit("event.message", message);
  const ctx: AgentContext = onMessage.mock.calls[0]![1];
  expect(onMessage).toHaveBeenCalledWith(message, ctx);
  const stream = { stream_id: "s", conversation_id: conversation };
  const block = { type: "markdown", id: "md", text: "hello" } as const;
  await ctx.startStream({ ...stream, reply_to_message_id: id });
  await ctx.sendDelta({ ...stream, op: "append_markdown", block_id: "md", delta: "hello" });
  await ctx.sendDelta({ ...stream, op: "upsert_block", block_id: "md", block });
  await ctx.endStream({ ...stream, blocks: [block], status: "final", plain_text: "hello" });
  await ctx.sendMessage({ conversation_id: conversation, client_msg_id: "answer", blocks: [block] });
  await ctx.requestApproval({ conversation_id: conversation, client_msg_id: "request", title: "review", payload: { secret: 8 } });
  expect(ws.sent.map((f) => f.type)).toEqual([
    "agent.auth", "stream.start", "stream.delta", "stream.delta", "stream.end", "message.send", "approval.request",
  ]);
  expect(ws.sent[3]?.payload).toEqual({ ...stream, op: "upsert_block", block_id: "md", block });
  expect(ws.sent.at(-1)?.payload).toMatchObject({ payload: { secret: 8 } });
  const decision = { approval_id: id, decided_by: id, decision: "approved", payload: { secret: 8 } };
  ws.emit("event.approval.decided", decision);
  expect(onApprovalDecided).toHaveBeenCalledWith(decision, ctx);
  await expect(ctx.sendMessage({ conversation_id: conversation, client_msg_id: "bad", blocks: [] })).rejects.toThrow();
  await expect(ctx.sendDelta({ ...stream, op: "append_markdown", block_id: "md", delta: "" })).rejects.toThrow();
  await expect(client.send({ type: "pong", payload: {}, ts } as unknown as AgentToServerFrame)).rejects.toThrow();
  expect(ws.sent).toHaveLength(7);
  await client.close();
});

it("rejects malformed, wrong-direction and out-of-order frames without leaking or crashing", async () => {
  const onError = vi.fn();
  const onMessage = vi.fn(async () => { throw new Error("sensitive user exception"); });
  const client = createAgentClient({ ...options, handlers: { onError, onMessage } });
  const ready = client.connect();
  const ws = latest();
  ws.open();
  ws.emit("event.message", message);
  ws.onmessage?.({ data: "{" });
  ws.emit("agent.auth", { token });
  ws.emit("agent.welcome", { agent_id: "invalid" });
  ws.emit("agent.welcome", { agent_id: agentId });
  await ready;
  ws.emit("agent.welcome", { agent_id: agentId });
  ws.emit("event.message", { ...message, extra: "invalid" });
  ws.emit("error", { code: "not_a_member", message: "Denied" });
  expect(onMessage).not.toHaveBeenCalled();
  ws.emit("event.message", message);
  await Promise.resolve();
  expect(onError.mock.calls.map(([detail]) => detail.code)).toEqual([
    "unexpected_frame", "invalid_frame", "invalid_frame", "invalid_frame", "unexpected_frame",
    "invalid_frame", "not_a_member", "handler_error",
  ]);
  expect(JSON.stringify(onError.mock.calls)).not.toContain("sensitive");
  expect(JSON.stringify(onError.mock.calls)).not.toContain(token);
  await client.close();
});

it("pings every 25s, resets the watchdog on pong, then stops permanently when kicked", async () => {
  const onKicked = vi.fn();
  const client = createAgentClient({ ...options, handlers: { onKicked } });
  const ready = client.connect();
  const ws = latest();
  ws.welcome();
  await ready;
  vi.advanceTimersByTime(24_999);
  expect(ws.sent).toHaveLength(1);
  for (const elapsed of [1, 25_000, 25_000]) {
    vi.advanceTimersByTime(elapsed);
    expect(ws.sent.at(-1)?.type).toBe("ping");
    ws.emit("pong", {});
  }
  expect(ws.sent).toHaveLength(4);
  ws.emit("agent.kicked", { reason: "replaced_by_new_connection" });
  ws.close(1008);
  await client.close();
  vi.advanceTimersByTime(120_000);
  expect(onKicked).toHaveBeenCalledExactlyOnceWith({ reason: "replaced_by_new_connection" }, expect.objectContaining({ agentId }));
  expect(MockWebSocket.sockets).toHaveLength(1);
  expect(ws.sent).toHaveLength(4);
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off exponentially, resets after welcome and rejects work from stale contexts", async () => {
  const onWelcome = vi.fn();
  const onKicked = vi.fn();
  const client = createAgentClient({ ...options, handlers: { onWelcome, onKicked } });
  const ready = client.connect();
  const first = latest();
  first.welcome();
  await ready;
  const stale: AgentContext = onWelcome.mock.calls[0]![1];
  first.close(1006);
  const reconnected = client.connect();
  for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
    const before = latest();
    vi.advanceTimersByTime(1_000 * delay - 1);
    expect(latest()).toBe(before);
    vi.advanceTimersByTime(1);
    expect(latest()).not.toBe(before);
    if (MockWebSocket.sockets.length < 8) {
      latest().onerror?.();
      latest().close(1006);
    }
  }
  const second = latest();
  second.welcome();
  await reconnected;
  expect(onWelcome).toHaveBeenCalledTimes(2);
  expect(second.sent[0]?.type).toBe("agent.auth");
  first.emit("agent.kicked", { reason: "stale" });
  await expect(stale.startStream({ stream_id: "stale", conversation_id: conversation })).rejects.toThrow(/no longer/);
  second.close(1006);
  vi.advanceTimersByTime(1_000);
  expect(latest()).not.toBe(second);
  latest().close(1006);
  await client.close();
  vi.advanceTimersByTime(60_000);
  expect(onKicked).toHaveBeenCalledExactlyOnceWith({ reason: "client_closed" }, expect.objectContaining({ agentId }));
  expect(MockWebSocket.sockets).toHaveLength(9);
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers from a silent opening and a silent authenticated socket", async () => {
  const client = createAgentClient(options);
  const ready = client.connect();
  vi.advanceTimersByTime(11_000);
  expect(MockWebSocket.sockets).toHaveLength(2);
  latest().welcome();
  await ready;
  vi.advanceTimersByTime(61_000);
  expect(MockWebSocket.sockets).toHaveLength(3);
  await client.close();
});

it("rejects pending connects on invalid credentials or explicit close and does not retry", async () => {
  const onError = vi.fn();
  const client = createAgentClient({ ...options, handlers: { onError } });
  const invalid = client.connect();
  latest().open();
  latest().emit("error", { code: "invalid_agent_token", message: "Denied" });
  await expect(invalid).rejects.toThrow(/invalid_agent_token/);
  expect(onError).toHaveBeenCalledWith({ code: "invalid_agent_token", message: "Denied" });
  vi.advanceTimersByTime(60_000);
  expect(MockWebSocket.sockets).toHaveLength(1);
  const closed = client.connect();
  await client.close();
  await expect(closed).rejects.toThrow(/client_closed/);
  vi.advanceTimersByTime(60_000);
  expect(MockWebSocket.sockets).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});
