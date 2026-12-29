import type { AgentToServerFrame, EventMessagePayload, MessageSendPayload } from "@hjm/protocol";
import { expect, expectTypeOf, it } from "vitest";
import {
  AGENT_WS_PATH, HAP_VERSION, createAgentClient,
  type AgentClient, type AgentClientOptions, type AgentContext, type AgentEventHandlers,
} from "../index.js";

it("exposes HAP v1 types without opening a connection or reporting a false success", () => {
  const handlers = {
    onMessage(event, ctx) {
      expectTypeOf(event).toEqualTypeOf<EventMessagePayload>();
      expectTypeOf(ctx).toEqualTypeOf<AgentContext>();
    },
  } satisfies AgentEventHandlers;
  const options: AgentClientOptions = {
    url: "wss://example.invalid" + AGENT_WS_PATH, token: "hjm_ag_example_only",
    capabilities: { approvals: true, streaming: true }, handlers,
  };
  expectTypeOf(createAgentClient).returns.toEqualTypeOf<AgentClient>();
  expectTypeOf<AgentClient["send"]>().parameter(0).toEqualTypeOf<AgentToServerFrame>();
  expectTypeOf<AgentContext["sendMessage"]>().parameter(0).toEqualTypeOf<MessageSendPayload>();
  expect(HAP_VERSION).toBe(1);
  expect(AGENT_WS_PATH).toBe("/ws/agent");
  expect(() => createAgentClient(options)).toThrow(/Stage 0/);
});
