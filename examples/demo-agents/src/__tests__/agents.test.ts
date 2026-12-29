import { ReadableStream } from "node:stream/web";
import type { AgentContext } from "@hjm/agent-sdk";
import {
  ApprovalRequestPayloadSchema, MessageSendPayloadSchema, StreamDeltaPayloadSchema,
  StreamEndPayloadSchema, StreamStartPayloadSchema, type EventMessagePayload,
} from "@hjm/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createLLMHandlers } from "../llm-adapter-agent.js";
import { opsHandlers } from "../ops-approval-agent.js";

const agentId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const conversation = "00000000-0000-4000-8000-000000000003";
const ts = "2026-12-29T10:00:00.000Z";

function incoming(text: string): EventMessagePayload {
  return {
    mentioned: true, context_messages: [],
    message: {
      id, conversation_id: conversation, seq: 1, status: "final", sender_kind: "human", sender_id: id,
      client_msg_id: "human", reply_to_message_id: null, plain_text: text,
      blocks: [{ type: "markdown", id: "user", text }], created_at: ts, updated_at: ts,
    },
  };
}

function context() {
  const calls: string[] = [];
  const record = <T>(name: string, schema: { parse: (value: unknown) => T }) =>
    vi.fn(async (value: T) => {
      schema.parse(value);
      calls.push(name);
    });
  const ctx = {
    agentId,
    startStream: record("start", StreamStartPayloadSchema),
    sendDelta: record("delta", StreamDeltaPayloadSchema),
    endStream: record("end", StreamEndPayloadSchema),
    sendMessage: record("send", MessageSendPayloadSchema),
    requestApproval: record("request", ApprovalRequestPayloadSchema),
  } satisfies AgentContext;
  return { ctx, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("streams the simulated checks in order without requesting approval for a status query", async () => {
  vi.useFakeTimers();
  const { ctx, calls } = context();
  const pending = opsHandlers.onMessage(incoming("@ops 节点状态"), ctx);
  await vi.runAllTimersAsync();
  await pending;
  expect(calls).toEqual(["start", "delta", "delta", "delta", "delta", "delta", "end"]);
  const start = ctx.startStream.mock.calls[0]![0];
  expect(start).toMatchObject({ conversation_id: conversation, reply_to_message_id: id });
  const deltas = ctx.sendDelta.mock.calls.map(([d]) => d);
  expect(deltas.map((d) => d.op === "upsert_block" ? d.block.type : d.op)).toEqual([
    "thinking", "tool_call", "append_markdown", "append_markdown", "append_markdown",
  ]);
  const end = ctx.endStream.mock.calls[0]![0];
  expect(end.status).toBe("final");
  expect(end.blocks.map((b) => b.type)).toEqual(["thinking", "tool_call", "markdown"]);
  expect(end.stream_id).toBe(start.stream_id);
  expect(end.plain_text).toBe(deltas.map((d) => d.op === "append_markdown" ? d.delta : "").join(""));
  expect(ctx.requestApproval).not.toHaveBeenCalled();
  expect(ctx.sendMessage).not.toHaveBeenCalled();
});

it.each(["重启", "重载", "审批", "APPROVE"])("requests one real approval for %s and routes both outcomes", async (text) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(ts));
  const { ctx, calls } = context();
  const pending = opsHandlers.onMessage(incoming(text), ctx);
  await vi.runAllTimersAsync();
  await pending;
  expect(calls.slice(-2)).toEqual(["end", "request"]);
  expect(ctx.requestApproval).toHaveBeenCalledTimes(1);
  expect(ctx.sendMessage).not.toHaveBeenCalled();
  const request = ctx.requestApproval.mock.calls[0]![0];
  expect(request).toMatchObject({
    conversation_id: conversation, risk_level: "high",
    payload: { conversation_id: conversation, reply_to_message_id: id, action: text === "重启" ? "重启" : "重载" },
  });
  expect(Date.parse(request.expires_at!)).toBeGreaterThan(Date.now());
  for (const decision of ["approved", "rejected"] as const) {
    const afterRestart = context().ctx;
    await opsHandlers.onApprovalDecided({
      approval_id: id, decision, decided_by: id, payload: { ...request.payload, secret: "do-not-print" },
    }, afterRestart);
    const reply = afterRestart.sendMessage.mock.calls[0]![0];
    expect(reply).toMatchObject({ conversation_id: conversation, reply_to_message_id: id, client_msg_id: "ops-result-" + id });
    expect(reply.plain_text).toContain(decision === "approved" ? "已模拟" : "未执行变更");
    expect(JSON.stringify(reply)).not.toContain("do-not-print");
  }
});

it("streams local Unicode echo without a key or network request", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { ctx } = context();
  const prompt = "没有密钥时仍然可以验收流式输出 🛰️";
  const pending = createLLMHandlers({}).onMessage(incoming(prompt), ctx);
  await vi.runAllTimersAsync();
  await pending;
  expect(fetch).not.toHaveBeenCalled();
  expect(ctx.sendDelta.mock.calls.length).toBeGreaterThan(1);
  expect(ctx.endStream.mock.calls[0]![0]).toMatchObject({ status: "final", plain_text: "本地回显 · " + prompt });
});

const model = { OPENAI_API_BASE: "http://localhost:8000/v1/", OPENAI_API_KEY: "fixture", OPENAI_MODEL: "test-model" };

it("decodes split UTF-8 and SSE lines and sends only the current text to the configured model", async () => {
  const bytes = new TextEncoder().encode([
    ": comment\r\n\r\n",
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
    "data: [DONE]",
  ].join(""));
  const body = new ReadableStream({
    start(out) {
      for (const byte of bytes) out.enqueue(Uint8Array.of(byte));
      out.close();
    },
  });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body));
  vi.stubGlobal("fetch", fetch);
  const { ctx } = context();
  const event = incoming("当前问题");
  event.context_messages.push(incoming("private history").message);
  await createLLMHandlers(model).onMessage(event, ctx);
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("http://localhost:8000/v1/chat/completions");
  expect(init?.headers).toMatchObject({ Authorization: "Bearer fixture" });
  expect(JSON.parse(String(init?.body))).toEqual({ model: "test-model", stream: true, messages: [{ role: "user", content: "当前问题" }] });
  expect(ctx.sendDelta.mock.calls.map(([part]) => part.op === "append_markdown" && part.delta)).toEqual(["你", "好"]);
  expect(ctx.endStream.mock.calls[0]![0]).toMatchObject({ status: "final", plain_text: "你好" });
});

it.each([
  new Response("confidential upstream error", { status: 401 }),
  new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
  new Response("data: invalid JSON\n\n"),
])("ends a failed model stream without leaking upstream errors", async (response) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  const { ctx } = context();
  await createLLMHandlers(model).onMessage(incoming("hello"), ctx);
  expect(ctx.endStream).toHaveBeenCalledTimes(1);
  expect(ctx.endStream.mock.calls[0]![0].status).toBe("failed");
  expect(JSON.stringify(ctx.endStream.mock.calls)).not.toMatch(/fixture|confidential/);
});
