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
  it("keeps the order and explicit false values of all seven variants", () => {
    expect(new Set(examples.blocks.map((b) => b.type))).toEqual(
      new Set(["thinking", "tool_call", "markdown", "action_card", "embed_card", "image", "file"]),
    );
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

  it.each(["image", "file"])("validates %s attachment metadata in JSON Schema and Zod", (type) => {
    const base = { type, id: "b", attachment_id: id, url: "/media", filename: "a.png", mime_type: "image/png", size_bytes: 1 };
    expect(validateBlocks([base])).toBe(true);
    expect(parseMessageBlocks([base])).toStrictEqual([base]);
    const invalid = [
      { attachment_id: "bad" }, { url: "" }, { filename: "" }, { mime_type: "" },
      { size_bytes: 0 }, { size_bytes: 1.5 }, { size_bytes: Number.MAX_SAFE_INTEGER + 1 },
      { storage_key: "private" },
      ...(type === "image" ? [{ width: 0 }, { height: -1 }, { alt: null }] : [{ width: 1 }, { alt: "" }]),
    ];
    for (const patch of invalid) {
      const value = { ...base, ...patch };
      expect(isRichBlock(value)).toBe(false);
      expect(validateBlocks([value])).toBe(false);
    }
    for (const field of Object.keys(base)) {
      const missing = Object.fromEntries(Object.entries(base).filter(([key]) => key !== field));
      expect(isRichBlock(missing)).toBe(false);
      expect(validateBlocks([missing])).toBe(false);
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
    name: "/ws/client", schema: client, parse: parseClientWsFrame, count: 22,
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

  it("accepts absent or nullable update fields and rejects malformed nested payloads", () => {
    const valid = ajv.getSchema(client.$id)!;
    const update = MessageSchema.parse(examples.ServerToClient.find((f) => f.type === "message.updated")?.payload.message);
    const conversation = examples.ServerToClient.find((f) => f.type === "conversation.updated")!.payload.conversation!;
    const member = conversation.members[0]!;
    const changeMessage = (fields: object) => frame("message.updated", { message: { ...update, ...fields } });
    const changeMember = (fields: object) => frame("conversation.updated", {
      conversation: { ...conversation, disbanded_at: null, members: [{ ...member, ...fields }] },
    });
    for (const value of [
      frame("message.updated", { message }),
      changeMessage({ edited_at: null, recalled_at: null, reply_preview: null, reactions: [] }),
      changeMember({ is_pinned: false, pinned_at: null }),
    ]) {
      expect(valid(value)).toBe(true);
      expect(parseClientWsFrame(value)).toStrictEqual(value);
    }
    for (const value of [
      changeMessage({ reactions: [{ emoji: "👍", count: 0, user_ids: [id] }] }),
      changeMessage({ reactions: [{ emoji: "👍", count: 1, user_ids: ["bad"] }] }),
      changeMessage({ reply_preview: { ...update.reply_preview, seq: 0 } }),
      changeMessage({ recalled_at: "later" }),
      changeMember({ hidden_before_seq: 0 }),
      changeMember({ pinned_at: "now" }),
      frame("conversation.updated", { message }),
    ]) {
      expect(valid(value)).toBe(false);
      expect(() => parseClientWsFrame(value)).toThrow();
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
  // ARCHITECTURE.md lists v0.1. Pin the additional v0.2 bindings independently.
  const imRoutes = {
    updateProfile: "PATCH /api/v1/users/me",
    changePassword: "POST /api/v1/auth/password",
    listSessions: "GET /api/v1/auth/sessions",
    revokeSession: "DELETE /api/v1/auth/sessions/{id}",
    updateFriendRemark: "PATCH /api/v1/friends/{userId}/remark",
    removeFriend: "DELETE /api/v1/friends/{userId}",
    blockUser: "POST /api/v1/friends/{userId}/block",
    unblockUser: "DELETE /api/v1/friends/{userId}/block",
    listBlockedUsers: "GET /api/v1/friends/blocked",
    updateConversation: "PATCH /api/v1/conversations/{id}",
    updateMemberRole: "PATCH /api/v1/conversations/{id}/members/{userId}/role",
    transferGroupOwner: "POST /api/v1/conversations/{id}/transfer-owner",
    leaveConversation: "POST /api/v1/conversations/{id}/leave",
    disbandGroup: "DELETE /api/v1/conversations/{id}",
    updateConversationPreferences: "PATCH /api/v1/conversations/{id}/preferences",
    editMessage: "PATCH /api/v1/conversations/{id}/messages/{messageId}",
    recallMessage: "POST /api/v1/conversations/{id}/messages/{messageId}/recall",
    toggleReaction: "PUT /api/v1/conversations/{id}/messages/{messageId}/reactions",
    uploadAttachment: "POST /api/v1/attachments",
    downloadAttachment: "GET /api/v1/attachments/{id}",
    assignUserChatNo: "PATCH /api/v1/admin/users/{id}/chat-no",
    searchMessages: "GET /api/v1/messages/search",
  };

  it("matches every documented method and route, including path parameter names", () => {
    const doc = readFileSync(new URL("../../../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
    const routes = [...doc.matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[^?`]+)(?:\?[^`]*)?`/g)]
      .map(([, method, route]) => method + " /api/v1" + route);
    const operations = Object.values(restOperations).map((op) => op.method + " " + op.url);
    expect(routes).toHaveLength(37);
    expect(operations.sort()).toEqual([...routes, ...Object.values(imRoutes)].sort());
    for (const name of Object.keys(imRoutes) as (keyof typeof imRoutes)[]) {
      const op = restOperations[name];
      expect(op.method + " " + op.url).toBe(imRoutes[name]);
      expect(op.status).toBe(name === "uploadAttachment" ? 201 : 200);
      const keys = [...op.url.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      expect("path" in op).toBe(keys.length > 0);
      if ("path" in op) {
        const params = Object.fromEntries(keys.map((key) => [key, id]));
        expect(op.path.parse(params)).toStrictEqual(params);
        for (const key of keys) {
          expect(op.path.safeParse({ ...params, [key]: "bad" }).success).toBe(false);
          expect(op.path.safeParse({ ...params, [key]: undefined }).success).toBe(false);
        }
      }
    }
  });

  it("validates OpenAPI 3.1, local references, operation bindings and admin roles", async () => {
    const path = fileURLToPath(new URL("../../../../contracts/openapi.yaml", import.meta.url));
    const spec = await SwaggerParser.validate(path, { resolve: { http: false } });
    expect(spec).toMatchObject({ openapi: "3.1.0", security: [{ bearerAuth: [] }] });
    const operations = Object.entries(restOperations);
    expect(operations).toHaveLength(59);
    expect(operations.filter(([, op]) => op.url.includes("/admin/"))).toHaveLength(11);
    for (const [operationId, op] of operations) {
      const item = spec.paths?.[op.url];
      const method = op.method.toLowerCase() as "get" | "post" | "delete" | "patch" | "put";
      if (operationId in imRoutes) {
        expect(item?.[method]?.security ?? spec.security).toEqual(
          operationId === "downloadAttachment" ? [] : [{ bearerAuth: [] }],
        );
      }
      const content = operationId === "downloadAttachment"
        ? { "application/octet-stream": { schema: { type: "string", format: "binary" } } }
        : { "application/json": { schema: expect.any(Object) } };
      expect(item?.[method]).toMatchObject({
        operationId,
        ...(op.url.includes("/admin/") ? { "x-required-roles": ["owner", "admin"], "x-audit": true } : {}),
        responses: {
          [op.status]: { content },
          default: { content: { "application/json": { schema: { required: ["error"] } } } },
        },
      });
    }
    expect(spec.paths?.["/api/v1/attachments"]?.post).toMatchObject({
      requestBody: {
        required: true,
        content: { "multipart/form-data": { schema: {
          type: "object", required: ["file", "kind"], additionalProperties: false,
          properties: {
            file: { type: "string", format: "binary" },
            kind: { enum: ["image", "file", "avatar"] },
            conversation_id: { type: "string", format: "uuid" },
          },
        } } },
      },
    });
  });

  it("validates IM request bodies, including empty strings, explicit false and nonempty patches", () => {
    const ops = restOperations;
    for (const [schema, value, invalid] of [
      [ops.updateProfile.body, { bio: "", avatar_url: "" }, { display_name: "" }],
      [ops.changePassword.body, { current_password: "old", new_password: "new" }, { new_password: "new" }],
      [ops.updateFriendRemark.body, { remark: "" }, { remark: null }],
      [ops.updateConversation.body, { announcement: "" }, { title: "" }],
      [ops.updateMemberRole.body, { role: "admin" }, { role: "owner" }],
      [ops.transferGroupOwner.body, { new_owner_id: id }, { new_owner_id: "bad" }],
      [ops.updateConversationPreferences.body, { is_pinned: false, is_muted: true, hide: false }, { hide: 1 }],
      [ops.editMessage.body, { blocks: examples.blocks, plain_text: "" }, { blocks: [] }],
      [ops.toggleReaction.body, { emoji: "👍", active: false }, { emoji: "", active: true }],
      [ops.assignUserChatNo.body, { chat_no: "888888" }, { chat_no: "012345" }],
    ] as const) {
      expect(schema.parse(value)).toStrictEqual(value);
      for (const bad of [{}, invalid, { ...value, extra: 1 }]) expect(schema.safeParse(bad).success).toBe(false);
    }
    expect(ops.register.body.parse({ email: "a@example.com", password: "pw", display_name: "Alice" }))
      .toEqual({ email: "a@example.com", password: "pw", display_name: "Alice" });
    expect(ops.toggleReaction.body.safeParse({ emoji: "👍" }).success).toBe(false);
    expect(ops.updateConversationPreferences.body.parse({ is_muted: false })).toEqual({ is_muted: false });
    expect(ops.updateMemberRole.body.parse({ role: "member" })).toEqual({ role: "member" });
  });

  it("returns only public profile, session and update fields", () => {
    const ops = restOperations;
    const session = { id, device_name: "Mac", created_at: ts, expires_at: ts, is_current: false };
    expect(ops.listSessions.response.parse({ sessions: [session] })).toEqual({ sessions: [session] });
    for (const bad of [{ is_current: 0 }, { token_hash: "private" }, { expires_at: "later" }]) {
      expect(ops.listSessions.response.safeParse({ sessions: [{ ...session, ...bad }] }).success).toBe(false);
    }
    const profile = { id, chat_no: "100002", username: "user", display_name: "U", avatar_url: "", bio: "你好", remark: "" };
    expect(ops.listBlockedUsers.response.parse({ friends: [profile] })).toEqual({ friends: [profile] });
    const user = { ...examples.ServerToClient.find((f) => f.type === "auth.ok")!.payload.user, bio: "" };
    expect(ops.updateProfile.response.parse({ user })).toEqual({ user });
    expect(ops.assignUserChatNo.response.parse({ user })).toEqual({ user });
    expect(ops.updateProfile.response.safeParse({ user: { ...user, remark: "private" } }).success).toBe(false);
    for (const op of [ops.changePassword, ops.revokeSession, ops.updateFriendRemark, ops.removeFriend,
      ops.blockUser, ops.unblockUser, ops.leaveConversation, ops.disbandGroup]) {
      expect(op.response).toBe(ops.logout.response);
    }
    for (const op of [ops.editMessage, ops.recallMessage, ops.toggleReaction]) {
      expect(op.response).toBe(ops.sendMessage.response);
    }
    expect(ops.updateConversation.response).toBe(ops.createGroup.response);
    expect(ops.transferGroupOwner.response).toBe(ops.createGroup.response);
    expect(ops.updateMemberRole.response).toBe(ops.updateAgentPolicy.response);
    expect(ops.updateConversationPreferences.response).toBe(ops.updateAgentPolicy.response);
  });

  it("distinguishes multipart uploads, public attachment metadata and binary downloads", () => {
    const { uploadAttachment: upload, downloadAttachment: download } = restOperations;
    expect(upload.contentType).toBe("multipart/form-data");
    expect(upload).not.toHaveProperty("body");
    expect(download.binary).toBe(true);
    expect(download).not.toHaveProperty("response");
    const attachment = {
      id, uploader_id: id, conversation_id: null, kind: "file", filename: "notes.txt", mime_type: "text/plain",
      size_bytes: 1, width: null, height: null, url: "/api/v1/attachments/" + id, created_at: ts,
    };
    expect(upload.response.parse({ attachment })).toStrictEqual({ attachment });
    for (const bad of [{ kind: "video" }, { width: 0 }, { size_bytes: 0 }, { storage_key: "secret" }, { sha256: "x" }]) {
      expect(upload.response.safeParse({ attachment: { ...attachment, ...bad } }).success).toBe(false);
    }
    for (const query of [{}, { exp: 1800000000, sig: "example", download: false }, { download: true }]) {
      expect(download.query.parse(query)).toStrictEqual(query);
    }
    for (const bad of [{ exp: 0.5 }, { sig: 1 }, { download: "yes" }, { token: "extra" }]) {
      expect(download.query.safeParse(bad).success).toBe(false);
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
    const user = { id, chat_no: "100001", username: "user", display_name: "U", avatar_url: "" };
    expect(PublicUserSchema.safeParse(user).success).toBe(true);
    expect(PublicUserSchema.safeParse({ ...user, chat_no: "0001" }).success).toBe(false);
    expect(PublicUserSchema.safeParse({ ...user, email: "private@example.org" }).success).toBe(false);
    expect(restOperations.searchMessages.query.parse({ q: "周会", conversation_id: id, limit: 20, offset: 0 }))
      .toEqual({ q: "周会", conversation_id: id, limit: 20, offset: 0 });
    expect(restOperations.searchMessages.query.safeParse({ q: "" }).success).toBe(false);
    expect(restOperations.searchMessages.query.safeParse({ q: "ok", limit: 51 }).success).toBe(false);
    const hit = {
      message_id: id, conversation_id: id, seq: 1, sender_kind: "human", sender_id: id,
      plain_text: "周会纪要", created_at: ts,
    };
    expect(restOperations.searchMessages.response.parse({ hits: [hit], total: 1, has_more: false }))
      .toEqual({ hits: [hit], total: 1, has_more: false });
    expect(restOperations.searchMessages.response.safeParse({ hits: [{ ...hit, blocks: [] }], total: 1, has_more: false }).success).toBe(false);
  });
});
