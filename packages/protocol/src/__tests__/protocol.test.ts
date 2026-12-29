import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import blocks from "../../../../contracts/blocks.schema.json";
import entities from "../../../../contracts/entities.schema.json";
import examples from "../../../../contracts/examples/wire.json";
import agent from "../../../../contracts/ws-agent.schema.json";
import client from "../../../../contracts/ws-client.schema.json";
import {
  AgentToServerFrameSchema, AgentTokenResponseSchema, APIErrorSchema,
  ApprovalSchema, ClientToServerFrameSchema, ConversationSchema, HealthResponseSchema,
  MessageSchema, PublicUserSchema,
  ServerToAgentFrameSchema, ServerToClientFrameSchema, UpdateAgentRequestSchema,
  isRichBlock, parseAgentWsFrame, parseClientWsFrame, parseMessageBlocks,
  restOperations,
} from "../index.js";

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
ajv.addSchema(blocks).addSchema(entities);
const validateBlocks = ajv.getSchema(blocks.$id)!;
const ts = "2026-12-29T14:50:00Z";
const id = "00000000-0000-4000-8000-000000000001";
const frame = (type: string, payload: unknown) => ({ type, ts, payload });

describe("message blocks", () => {
  it("keeps the order and explicit false values of all five variants", () => {
    expect(validateBlocks(examples.blocks)).toBe(true);
    expect(parseMessageBlocks(examples.blocks)).toStrictEqual(examples.blocks);
    expect(examples.blocks.every(isRichBlock)).toBe(true);
    expect(parseMessageBlocks([])).toEqual([]);
  });

  it.each(examples.blocks)("rejects invalid and unknown fields on $type", (block) => {
    for (const invalid of [{ ...block, id: "" }, { ...block, unexpected: 1 }]) {
      expect(isRichBlock(invalid)).toBe(false);
      expect(validateBlocks([invalid])).toBe(false);
      expect(() => parseMessageBlocks([invalid])).toThrow();
    }
  });

  it.each([
    { type: "markdown", id: "m", text: 1 },
    { type: "thinking", id: "t", summary: "Done", steps: [{}] },
    { type: "tool_call", id: "t", name: "run", status: "unknown" },
    { type: "action_card", id: "a", title: "Check", approval_id: id, status: "pending", risk_level: "other" },
    { type: "embed_card", id: "e", title: "" },
    { type: "html", id: "h" },
  ])("rejects a malformed $type block", (value) => {
    expect(isRichBlock(value)).toBe(false);
    expect(validateBlocks([value])).toBe(false);
  });
});

const gateways = [
  {
    name: "/ws/client", schema: client, parse: parseClientWsFrame, count: 20,
    directions: [
      { frames: examples.ClientToServer, allow: ClientToServerFrameSchema, deny: ServerToClientFrameSchema },
      { frames: examples.ServerToClient, allow: ServerToClientFrameSchema, deny: ClientToServerFrameSchema },
    ],
  },
  {
    name: "/ws/agent", schema: agent, parse: parseAgentWsFrame, count: 14,
    directions: [
      { frames: examples.AgentToServer, allow: AgentToServerFrameSchema, deny: ServerToAgentFrameSchema },
      { frames: examples.ServerToAgent, allow: ServerToAgentFrameSchema, deny: AgentToServerFrameSchema },
    ],
  },
];

for (const { name, schema, parse, count, directions } of gateways) {
  const valid = ajv.compile(schema);
  describe(name, () => {
    it("has examples for every frozen frame type", () => {
      const expected = schema.oneOf.flatMap((group) => group.oneOf.map((f) => f.properties.type.const));
      expect(expected).toHaveLength(count);
      const actual = directions.flatMap(({ frames }) => frames.map((f) => f.type));
      expect(new Set(actual)).toEqual(new Set(expected));
    });

    for (const { frames, allow, deny } of directions) {
      for (const value of frames) {
        const variant = "op" in value.payload ? " " + value.payload.op : "";
        it(`checks ${value.type}${variant} in both JSON Schema and Zod`, () => {
          expect(valid(value), ajv.errorsText(valid.errors)).toBe(true);
          expect(parse(value)).toStrictEqual(value);
          expect(allow.safeParse(value).success).toBe(true);
          expect(deny.safeParse(value).success).toBe(false);

          const invalid = { ...value, payload: { ...value.payload, extra: true } };
          expect(valid(invalid)).toBe(false);
          expect(() => parse(invalid)).toThrow();
        });
      }
    }

    it("enforces the envelope including its timestamp and correlation id", () => {
      const ping = frame("ping", {});
      for (const invalid of [
        null, { type: "ping", ts }, { ...ping, ts: "yesterday" }, { ...ping, req_id: "" },
        { ...ping, type: "ping.extra" }, { ...ping, payload: null }, { ...ping, token: "extra" },
      ]) {
        expect(valid(invalid)).toBe(false);
        expect(() => parse(invalid)).toThrow();
      }
    });
  });
}

it("rejects wrong directions, invalid ranges, forged decisions and incomplete stream operations", () => {
  for (const value of [
    frame("agent.hello", { capabilities: {} }),
    frame("conversation.sync", { conversation_id: id, after_seq: -1, limit: 101 }),
    frame("conversation.read", { conversation_id: id, read_seq: Number.MAX_SAFE_INTEGER + 1 }),
    frame("message.send", { conversation_id: id, client_msg_id: "x", blocks: [] }),
    frame("approval.decide", { approval_id: id, decision: "pending" }),
    frame("message.stream.delta", { message_id: id, conversation_id: id, op: "upsert_block", block_id: "a" }),
  ]) expect(() => parseClientWsFrame(value)).toThrow();
  for (const value of [
    frame("auth", { access_token: "client" }),
    frame("agent.auth", { token: "bad-prefix" }),
    frame("agent.hello", { capabilities: { streaming: 1 } }),
    frame("stream.delta", { stream_id: "s", conversation_id: id, op: "append_markdown", block_id: "a" }),
    frame("stream.end", { stream_id: "s", conversation_id: id, status: "streaming", blocks: [], plain_text: "" }),
  ]) expect(() => parseAgentWsFrame(value)).toThrow();
});

describe("cross-field constraints", () => {
  const message = MessageSchema.parse(
    examples.ServerToClient.find((f) => f.type === "message.created")?.payload.message,
  );
  const approval = ApprovalSchema.parse(
    examples.ServerToClient.find((f) => f.type === "approval.updated")?.payload.approval,
  );

  it("allows a null sender only for system messages", () => {
    const valid = ajv.getSchema(entities.$id + "#/$defs/Message")!;
    for (const sender_kind of ["human", "agent", "system"]) {
      const input = { ...message, sender_kind, sender_id: null };
      expect(valid(input)).toBe(sender_kind === "system");
      expect(MessageSchema.safeParse(input).success).toBe(sender_kind === "system");
    }
  });

  it("requires a complete human decision only for approved or rejected cards", () => {
    const valid = ajv.getSchema(entities.$id + "#/$defs/Approval")!;
    for (const status of ["pending", "approved", "rejected", "expired"]) {
      const decided = status === "approved" || status === "rejected";
      for (const decided_by of [id, null]) {
        for (const decided_at of [ts, null]) {
          const input = { ...approval, status, decided_by, decided_at };
          const expected = !!decided_at === decided && !!decided_by === decided;
          expect(valid(input)).toBe(expected);
          expect(ApprovalSchema.safeParse(input).success).toBe(expected);
        }
      }
    }
  });

  it("requires direct keys for direct conversations and null for groups", () => {
    const valid = ajv.getSchema(entities.$id + "#/$defs/Conversation")!;
    const base = { id, title: "", avatar_url: "", created_by: id, last_seq: 0,
      last_message_at: null, created_at: ts, updated_at: ts };
    for (const kind of ["dm", "agent_dm", "group"]) {
      for (const direct_key of [null, kind + ":" + id + ":" + message.conversation_id]) {
        const input = { ...base, kind, direct_key };
        const expected = (kind === "group") === (direct_key === null);
        expect(valid(input)).toBe(expected);
        expect(ConversationSchema.safeParse(input).success).toBe(expected);
      }
    }
  });
});

describe("REST", () => {
  it("matches every documented method and route, including path parameter names", () => {
    const doc = readFileSync(new URL("../../../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
    const routes = [...doc.matchAll(/`(GET|POST|PATCH|DELETE) (\/[^?`]+)(?:\?[^`]*)?`/g)]
      .map(([, method, route]) => method + " /api/v1" + route);
    const operations = Object.values(restOperations).map((op) => op.method + " " + op.url);
    expect(operations.sort()).toEqual(routes.sort());
  });

  it("validates OpenAPI 3.1, local references, operation bindings and admin roles", async () => {
    const path = fileURLToPath(new URL("../../../../contracts/openapi.yaml", import.meta.url));
    const spec = await SwaggerParser.validate(path, { resolve: { http: false } });
    expect(spec).toMatchObject({ openapi: "3.1.0" });
    const operations = Object.entries(restOperations);
    expect(operations).toHaveLength(37);
    expect(operations.filter(([, op]) => op.url.includes("/admin/"))).toHaveLength(10);
    for (const [operationId, op] of operations) {
      const item = spec.paths?.[op.url];
      const method = op.method.toLowerCase() as "get" | "post" | "delete" | "patch";
      expect(item?.[method]).toMatchObject({
        operationId,
        ...(op.url.includes("/admin/") ? { "x-required-roles": ["owner", "admin"], "x-audit": true } : {}),
        responses: {
          [op.status]: { content: { "application/json": { schema: expect.any(Object) } } },
          default: { content: { "application/json": { schema: { required: ["error"] } } } },
        },
      });
    }
  });

  it("accepts only documented error, status, parameter and body fields", () => {
    expect(HealthResponseSchema.parse({ status: "ok", db: "ok" }).db).toBe("ok");
    expect(APIErrorSchema.parse({ error: { code: "x", message: "failed", details: {} } }).error.code).toBe("x");
    expect(APIErrorSchema.safeParse({ code: "x", message: "failed" }).success).toBe(false);
    expect(restOperations.listMessages.path.safeParse({ id: "x" }).success).toBe(false);
    expect(restOperations.listMessages.query.safeParse({ limit: 0 }).success).toBe(false);
    expect(UpdateAgentRequestSchema.safeParse({}).success).toBe(false);
    expect(AgentTokenResponseSchema.safeParse({ token: "bad", agent: {} }).success).toBe(false);
    const user = { id, username: "user", display_name: "U", avatar_url: "" };
    expect(PublicUserSchema.safeParse(user).success).toBe(true);
    expect(PublicUserSchema.safeParse({ ...user, email: "private@example.org" }).success).toBe(false);
  });
});
