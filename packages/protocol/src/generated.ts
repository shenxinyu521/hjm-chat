// Code generated from contracts/ by pnpm --filter @hjm/protocol generate. DO NOT EDIT.
import { z } from "zod";

const timestamp = z.iso.datetime({ offset: true }).regex(/T\d{2}:\d{2}:\d{2}/);

function whenFields(condition: z.ZodType, yes: z.ZodType, no?: z.ZodType) {
  return (value: unknown) => {
    const rule = condition.safeParse(value).success ? yes : no;
    return !rule || rule.safeParse(value).success;
  };
}

export const ToolCallStatusSchema = z.enum(["pending","running","succeeded","failed"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const RiskLevelSchema = z.enum(["low","medium","high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ApprovalStatusSchema = z.enum(["pending","approved","rejected","expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const MarkdownBlockSchema = z.strictObject({
  type: z.literal("markdown"),
  id: z.string().min(1),
  text: z.string(),
});
export type MarkdownBlock = z.infer<typeof MarkdownBlockSchema>;

export const ThinkingBlockSchema = z.strictObject({
  type: z.literal("thinking"),
  id: z.string().min(1),
  summary: z.string(),
  steps: z.array(z.string()).optional(),
  collapsed: z.boolean().optional(),
});
export type ThinkingBlock = z.infer<typeof ThinkingBlockSchema>;

export const ToolCallBlockSchema = z.strictObject({
  type: z.literal("tool_call"),
  id: z.string().min(1),
  name: z.string().min(1),
  status: ToolCallStatusSchema,
  input_preview: z.string().optional(),
  output_preview: z.string().optional(),
});
export type ToolCallBlock = z.infer<typeof ToolCallBlockSchema>;

export const ActionCardBlockSchema = z.strictObject({
  type: z.literal("action_card"),
  id: z.string().min(1),
  approval_id: z.guid(),
  title: z.string().min(1),
  description: z.string().optional(),
  target: z.string().optional(),
  diff_preview: z.string().optional(),
  risk_level: RiskLevelSchema,
  status: ApprovalStatusSchema,
  approve_label: z.string().min(1).optional(),
  reject_label: z.string().min(1).optional(),
});
export type ActionCardBlock = z.infer<typeof ActionCardBlockSchema>;

export const EmbedCardBlockSchema = z.strictObject({
  type: z.literal("embed_card"),
  id: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  badge: z.string().optional(),
});
export type EmbedCardBlock = z.infer<typeof EmbedCardBlockSchema>;

export const ImageBlockSchema = z.strictObject({
  type: z.literal("image"),
  id: z.string().min(1),
  attachment_id: z.guid(),
  url: z.string().min(1),
  filename: z.string().min(1),
  mime_type: z.string().min(1),
  size_bytes: z.int().min(1).max(9007199254740991),
  width: z.int().min(1).max(2147483647).optional(),
  height: z.int().min(1).max(2147483647).optional(),
  alt: z.string().optional(),
});
export type ImageBlock = z.infer<typeof ImageBlockSchema>;

export const FileBlockSchema = z.strictObject({
  type: z.literal("file"),
  id: z.string().min(1),
  attachment_id: z.guid(),
  url: z.string().min(1),
  filename: z.string().min(1),
  mime_type: z.string().min(1),
  size_bytes: z.int().min(1).max(9007199254740991),
});
export type FileBlock = z.infer<typeof FileBlockSchema>;

export const RichBlockSchema = z.discriminatedUnion("type", [
  MarkdownBlockSchema,
  ThinkingBlockSchema,
  ToolCallBlockSchema,
  ActionCardBlockSchema,
  EmbedCardBlockSchema,
  ImageBlockSchema,
  FileBlockSchema,
]);
export type RichBlock = z.infer<typeof RichBlockSchema>;

export const MessageBlocksSchema = z.array(RichBlockSchema);
export type MessageBlocks = z.infer<typeof MessageBlocksSchema>;

export const ActorKindSchema = z.enum(["human","agent"]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const SenderKindSchema = z.enum(["human","agent","system"]);
export type SenderKind = z.infer<typeof SenderKindSchema>;

export const RoleSchema = z.enum(["owner","admin","member"]);
export type Role = z.infer<typeof RoleSchema>;

export const UserStatusSchema = z.enum(["active","suspended"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const RegistrationModeSchema = z.enum(["open","invite_only"]);
export type RegistrationMode = z.infer<typeof RegistrationModeSchema>;

export const FriendshipStatusSchema = z.enum(["pending","accepted","rejected","blocked"]);
export type FriendshipStatus = z.infer<typeof FriendshipStatusSchema>;

export const AgentModeSchema = z.enum(["reverse_ws","webhook","local_mcp"]);
export type AgentMode = z.infer<typeof AgentModeSchema>;

export const AgentStatusSchema = z.enum(["active","disabled","revoked"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentContextPolicySchema = z.enum(["mention_only","full_channel"]);
export type AgentContextPolicy = z.infer<typeof AgentContextPolicySchema>;

export const ConversationKindSchema = z.enum(["dm","group","agent_dm"]);
export type ConversationKind = z.infer<typeof ConversationKindSchema>;

export const MessageStatusSchema = z.enum(["streaming","final","failed","recalled"]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const AttachmentKindSchema = z.enum(["image","file","avatar"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const StreamStatusSchema = z.enum(["final","failed"]);
export type StreamStatus = z.infer<typeof StreamStatusSchema>;

export const ApprovalDecisionSchema = z.enum(["approved","rejected"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ErrorDetailSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.json()).optional(),
});
export type ErrorDetail = z.infer<typeof ErrorDetailSchema>;

export const APIErrorSchema = z.strictObject({
  error: ErrorDetailSchema,
});
export type APIError = z.infer<typeof APIErrorSchema>;

export const ActorSchema = z.strictObject({
  actor_kind: ActorKindSchema,
  actor_id: z.guid(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const PublicUserSchema = z.strictObject({
  id: z.guid(),
  chat_no: z.string().regex(new RegExp("^[1-9][0-9]{4,11}$")),
  username: z.string().regex(new RegExp("^[a-zA-Z0-9_]{3,32}$")),
  display_name: z.string().min(1),
  avatar_url: z.string(),
  bio: z.string().optional(),
  remark: z.string().optional(),
});
export type PublicUser = z.infer<typeof PublicUserSchema>;

export const UserSchema = z.strictObject({
  id: z.guid(),
  chat_no: z.string().regex(new RegExp("^[1-9][0-9]{4,11}$")),
  username: z.string().regex(new RegExp("^[a-zA-Z0-9_]{3,32}$")),
  display_name: z.string().min(1),
  avatar_url: z.string(),
  bio: z.string().optional(),
  email: z.email(),
  role: RoleSchema,
  status: UserStatusSchema,
  created_at: timestamp,
  updated_at: timestamp,
});
export type User = z.infer<typeof UserSchema>;

export const RefreshSessionSchema = z.strictObject({
  id: z.guid(),
  user_id: z.guid(),
  device_name: z.string(),
  expires_at: timestamp,
  revoked_at: timestamp.nullable(),
  created_at: timestamp,
});
export type RefreshSession = z.infer<typeof RefreshSessionSchema>;

export const SessionInfoSchema = z.strictObject({
  id: z.guid(),
  device_name: z.string(),
  expires_at: timestamp,
  created_at: timestamp,
  is_current: z.boolean(),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const InviteCodeSchema = z.strictObject({
  code: z.string().min(1),
  created_by: z.guid(),
  max_uses: z.int().min(1).max(2147483647),
  used_count: z.int().min(0).max(2147483647),
  expires_at: timestamp.nullable(),
  created_at: timestamp,
});
export type InviteCode = z.infer<typeof InviteCodeSchema>;

export const SystemSettingSchema = z.strictObject({
  key: z.string().min(1),
  value: z.record(z.string(), z.json()),
  updated_by: z.guid().nullable(),
  updated_at: timestamp,
});
export type SystemSetting = z.infer<typeof SystemSettingSchema>;

export const RegistrationSettingSchema = z.strictObject({
  mode: RegistrationModeSchema,
});
export type RegistrationSetting = z.infer<typeof RegistrationSettingSchema>;

export const SystemSettingsSchema = z.strictObject({
  registration_mode: RegistrationSettingSchema,
});
export type SystemSettings = z.infer<typeof SystemSettingsSchema>;

export const FriendshipSchema = z.strictObject({
  id: z.guid(),
  requester_id: z.guid(),
  addressee_id: z.guid(),
  status: FriendshipStatusSchema,
  created_at: timestamp,
  updated_at: timestamp,
});
export type Friendship = z.infer<typeof FriendshipSchema>;

export const FriendRequestSchema = z.strictObject({
  friendship: FriendshipSchema,
  requester: PublicUserSchema,
  addressee: PublicUserSchema,
});
export type FriendRequest = z.infer<typeof FriendRequestSchema>;

export const AgentCommandSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string(),
});
export type AgentCommand = z.infer<typeof AgentCommandSchema>;

export const AgentCapabilitiesSchema = z.strictObject({
  streaming: z.boolean().optional(),
  approvals: z.boolean().optional(),
  commands: z.array(AgentCommandSchema).optional(),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;

export const AgentSchema = z.strictObject({
  id: z.guid(),
  owner_user_id: z.guid(),
  handle: z.string().regex(new RegExp("^[a-z0-9-]+$")),
  display_name: z.string().min(1),
  description: z.string(),
  avatar_url: z.string(),
  mode: AgentModeSchema,
  status: AgentStatusSchema,
  capabilities: AgentCapabilitiesSchema,
  token_prefix: z.string().min(1),
  last_seen_at: timestamp.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
});
export type Agent = z.infer<typeof AgentSchema>;

export const ConversationMemberSchema = z.strictObject({
  conversation_id: z.guid(),
  actor_kind: ActorKindSchema,
  actor_id: z.guid(),
  role: RoleSchema,
  agent_context_policy: AgentContextPolicySchema,
  last_read_seq: z.int().min(0).max(9007199254740991),
  joined_at: timestamp,
  is_pinned: z.boolean().optional(),
  pinned_at: timestamp.nullable().optional(),
  is_muted: z.boolean().optional(),
});
export type ConversationMember = z.infer<typeof ConversationMemberSchema>;

export const ConversationSchema = z.strictObject({
  id: z.guid(),
  kind: ConversationKindSchema,
  group_no: z.string().regex(new RegExp("^[1-9][0-9]{5,11}$")).nullable().optional(),
  title: z.string(),
  avatar_url: z.string(),
  announcement: z.string().optional(),
  disbanded_at: timestamp.nullable().optional(),
  direct_key: z.string().nullable(),
  created_by: z.guid(),
  last_seq: z.int().min(0).max(9007199254740991),
  last_message_at: timestamp.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
  members: z.array(ConversationMemberSchema).optional(),
}).refine(whenFields(
  z.object({ kind: z.literal("group") }),
  z.object({ direct_key: z.null() }),
  z.object({ direct_key: z.string().min(1) }),
));
export type Conversation = z.infer<typeof ConversationSchema>;

export const ReactionGroupSchema = z.strictObject({
  emoji: z.string().min(1),
  count: z.int().min(1).max(9007199254740991),
  user_ids: z.array(z.guid()),
});
export type ReactionGroup = z.infer<typeof ReactionGroupSchema>;

export const ReplyPreviewSchema = z.strictObject({
  id: z.guid(),
  seq: z.int().min(1).max(9007199254740991),
  sender_kind: SenderKindSchema,
  sender_id: z.guid().nullable(),
  plain_text: z.string(),
  status: MessageStatusSchema,
});
export type ReplyPreview = z.infer<typeof ReplyPreviewSchema>;

export const MessageSchema = z.strictObject({
  id: z.guid(),
  conversation_id: z.guid(),
  seq: z.int().min(1).max(9007199254740991),
  sender_kind: SenderKindSchema,
  sender_id: z.guid().nullable(),
  client_msg_id: z.string().min(1).nullable(),
  reply_to_message_id: z.guid().nullable(),
  status: MessageStatusSchema,
  blocks: MessageBlocksSchema,
  plain_text: z.string(),
  edited_at: timestamp.nullable().optional(),
  recalled_at: timestamp.nullable().optional(),
  reactions: z.array(ReactionGroupSchema).optional(),
  reply_preview: ReplyPreviewSchema.nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
}).refine(whenFields(
  z.object({ sender_kind: z.enum(["human","agent"]) }),
  z.object({ sender_id: z.string() }),
));
export type Message = z.infer<typeof MessageSchema>;

export const MessageSearchHitSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  seq: z.int().min(1).max(9007199254740991),
  sender_kind: SenderKindSchema,
  sender_id: z.guid().nullable(),
  plain_text: z.string(),
  created_at: timestamp,
});
export type MessageSearchHit = z.infer<typeof MessageSearchHitSchema>;

export const AttachmentSchema = z.strictObject({
  id: z.guid(),
  uploader_id: z.guid(),
  conversation_id: z.guid().nullable(),
  kind: AttachmentKindSchema,
  filename: z.string().min(1),
  mime_type: z.string().min(1),
  size_bytes: z.int().min(1).max(9007199254740991),
  width: z.int().min(1).max(2147483647).nullable(),
  height: z.int().min(1).max(2147483647).nullable(),
  url: z.string().min(1),
  created_at: timestamp,
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const ApprovalSchema = z.strictObject({
  id: z.guid(),
  message_id: z.guid(),
  conversation_id: z.guid(),
  agent_id: z.guid(),
  title: z.string().min(1),
  description: z.string(),
  target: z.string(),
  diff_preview: z.string(),
  risk_level: RiskLevelSchema,
  status: ApprovalStatusSchema,
  decided_by: z.guid().nullable(),
  decided_at: timestamp.nullable(),
  expires_at: timestamp.nullable(),
  created_at: timestamp,
}).refine(whenFields(
  z.object({ status: z.enum(["approved","rejected"]) }),
  z.object({ decided_by: z.string(), decided_at: z.string() }),
  z.object({ decided_by: z.null(), decided_at: z.null() }),
));
export type Approval = z.infer<typeof ApprovalSchema>;

export const AgentApprovalSchema = z.strictObject({
  id: z.guid(),
  message_id: z.guid(),
  conversation_id: z.guid(),
  agent_id: z.guid(),
  title: z.string().min(1),
  description: z.string(),
  target: z.string(),
  diff_preview: z.string(),
  risk_level: RiskLevelSchema,
  status: ApprovalStatusSchema,
  decided_by: z.guid().nullable(),
  decided_at: timestamp.nullable(),
  expires_at: timestamp.nullable(),
  created_at: timestamp,
  payload: z.record(z.string(), z.json()),
}).refine(whenFields(
  z.object({ status: z.enum(["approved","rejected"]) }),
  z.object({ decided_by: z.string(), decided_at: z.string() }),
  z.object({ decided_by: z.null(), decided_at: z.null() }),
));
export type AgentApproval = z.infer<typeof AgentApprovalSchema>;

export const AuditLogSchema = z.strictObject({
  id: z.int().min(1).max(9007199254740991),
  actor_kind: SenderKindSchema,
  actor_id: z.guid().nullable(),
  action: z.string().min(1),
  target_type: z.string().min(1),
  target_id: z.string().min(1),
  metadata: z.record(z.string(), z.json()),
  ip_address: z.string(),
  created_at: timestamp,
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const EmptyPayloadSchema = z.strictObject({});
export type EmptyPayload = z.infer<typeof EmptyPayloadSchema>;

export const MessageSendPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  client_msg_id: z.string().min(1),
  reply_to_message_id: z.guid().optional(),
  blocks: z.array(RichBlockSchema).min(1),
  plain_text: z.string().optional(),
});
export type MessageSendPayload = z.infer<typeof MessageSendPayloadSchema>;

export const AuthPayloadSchema = z.strictObject({
  access_token: z.string().min(1),
});
export type AuthPayload = z.infer<typeof AuthPayloadSchema>;

export const AuthOkPayloadSchema = z.strictObject({
  user: UserSchema,
  online_agents: z.array(z.guid()),
});
export type AuthOkPayload = z.infer<typeof AuthOkPayloadSchema>;

export const MessageAckPayloadSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  client_msg_id: z.string().min(1),
  seq: z.int().min(1).max(9007199254740991),
});
export type MessageAckPayload = z.infer<typeof MessageAckPayloadSchema>;

export const MessageCreatedPayloadSchema = z.strictObject({
  message: MessageSchema,
});
export type MessageCreatedPayload = z.infer<typeof MessageCreatedPayloadSchema>;

export const MessageUpdatedPayloadSchema = z.strictObject({
  message: MessageSchema,
});
export type MessageUpdatedPayload = z.infer<typeof MessageUpdatedPayloadSchema>;

export const MessageStreamStartPayloadSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  seq: z.int().min(1).max(9007199254740991),
  sender_kind: ActorKindSchema,
  sender_id: z.guid(),
});
export type MessageStreamStartPayload = z.infer<typeof MessageStreamStartPayloadSchema>;

export const MessageStreamAppendMarkdownSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  block_id: z.string().min(1),
  op: z.literal("append_markdown"),
  delta: z.string().min(1),
});
export type MessageStreamAppendMarkdown = z.infer<typeof MessageStreamAppendMarkdownSchema>;

export const MessageStreamUpsertBlockSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  block_id: z.string().min(1),
  op: z.literal("upsert_block"),
  block: RichBlockSchema,
});
export type MessageStreamUpsertBlock = z.infer<typeof MessageStreamUpsertBlockSchema>;

export const MessageStreamDeltaPayloadSchema = z.discriminatedUnion("op", [
  MessageStreamAppendMarkdownSchema,
  MessageStreamUpsertBlockSchema,
]);
export type MessageStreamDeltaPayload = z.infer<typeof MessageStreamDeltaPayloadSchema>;

export const MessageStreamEndPayloadSchema = z.strictObject({
  message_id: z.guid(),
  conversation_id: z.guid(),
  status: StreamStatusSchema,
  blocks: MessageBlocksSchema,
  plain_text: z.string(),
});
export type MessageStreamEndPayload = z.infer<typeof MessageStreamEndPayloadSchema>;

export const ConversationSyncPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  after_seq: z.int().min(0).max(9007199254740991),
  limit: z.int().min(1).max(100),
});
export type ConversationSyncPayload = z.infer<typeof ConversationSyncPayloadSchema>;

export const ConversationSyncResultPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  messages: z.array(MessageSchema),
  has_more: z.boolean(),
});
export type ConversationSyncResultPayload = z.infer<typeof ConversationSyncResultPayloadSchema>;

export const ConversationUpdatedPayloadSchema = z.strictObject({
  conversation: ConversationSchema,
});
export type ConversationUpdatedPayload = z.infer<typeof ConversationUpdatedPayloadSchema>;

export const ConversationReadPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  read_seq: z.int().min(0).max(9007199254740991),
});
export type ConversationReadPayload = z.infer<typeof ConversationReadPayloadSchema>;

export const ConversationReadUpdatedPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  actor_kind: ActorKindSchema,
  actor_id: z.guid(),
  read_seq: z.int().min(0).max(9007199254740991),
});
export type ConversationReadUpdatedPayload = z.infer<typeof ConversationReadUpdatedPayloadSchema>;

export const TypingUpdatePayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  is_typing: z.boolean(),
});
export type TypingUpdatePayload = z.infer<typeof TypingUpdatePayloadSchema>;

export const TypingUpdatedPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  actor_kind: ActorKindSchema,
  actor_id: z.guid(),
  is_typing: z.boolean(),
});
export type TypingUpdatedPayload = z.infer<typeof TypingUpdatedPayloadSchema>;

export const PresenceUpdatedPayloadSchema = z.strictObject({
  actor_kind: ActorKindSchema,
  actor_id: z.guid(),
  online: z.boolean(),
});
export type PresenceUpdatedPayload = z.infer<typeof PresenceUpdatedPayloadSchema>;

export const ApprovalDecidePayloadSchema = z.strictObject({
  approval_id: z.guid(),
  decision: ApprovalDecisionSchema,
});
export type ApprovalDecidePayload = z.infer<typeof ApprovalDecidePayloadSchema>;

export const ApprovalUpdatedPayloadSchema = z.strictObject({
  approval: ApprovalSchema,
});
export type ApprovalUpdatedPayload = z.infer<typeof ApprovalUpdatedPayloadSchema>;

export const AgentAuthPayloadSchema = z.strictObject({
  token: z.string().regex(new RegExp("^hjm_ag_[A-Za-z0-9_-]+$")),
});
export type AgentAuthPayload = z.infer<typeof AgentAuthPayloadSchema>;

export const AgentHelloPayloadSchema = z.strictObject({
  capabilities: AgentCapabilitiesSchema,
});
export type AgentHelloPayload = z.infer<typeof AgentHelloPayloadSchema>;

export const AgentWelcomePayloadSchema = z.strictObject({
  agent_id: z.guid(),
});
export type AgentWelcomePayload = z.infer<typeof AgentWelcomePayloadSchema>;

export const AgentKickedPayloadSchema = z.strictObject({
  reason: z.string().min(1),
});
export type AgentKickedPayload = z.infer<typeof AgentKickedPayloadSchema>;

export const EventMessagePayloadSchema = z.strictObject({
  message: MessageSchema,
  mentioned: z.boolean(),
  context_messages: z.array(MessageSchema),
});
export type EventMessagePayload = z.infer<typeof EventMessagePayloadSchema>;

export const EventApprovalDecidedPayloadSchema = z.strictObject({
  approval_id: z.guid(),
  decision: ApprovalDecisionSchema,
  decided_by: z.guid(),
  payload: z.record(z.string(), z.json()),
});
export type EventApprovalDecidedPayload = z.infer<typeof EventApprovalDecidedPayloadSchema>;

export const StreamStartPayloadSchema = z.strictObject({
  stream_id: z.string().min(1),
  conversation_id: z.guid(),
  reply_to_message_id: z.guid().optional(),
});
export type StreamStartPayload = z.infer<typeof StreamStartPayloadSchema>;

export const StreamAppendMarkdownSchema = z.strictObject({
  stream_id: z.string().min(1),
  conversation_id: z.guid(),
  block_id: z.string().min(1),
  op: z.literal("append_markdown"),
  delta: z.string().min(1),
});
export type StreamAppendMarkdown = z.infer<typeof StreamAppendMarkdownSchema>;

export const StreamUpsertBlockSchema = z.strictObject({
  stream_id: z.string().min(1),
  conversation_id: z.guid(),
  block_id: z.string().min(1),
  op: z.literal("upsert_block"),
  block: RichBlockSchema,
});
export type StreamUpsertBlock = z.infer<typeof StreamUpsertBlockSchema>;

export const StreamDeltaPayloadSchema = z.discriminatedUnion("op", [
  StreamAppendMarkdownSchema,
  StreamUpsertBlockSchema,
]);
export type StreamDeltaPayload = z.infer<typeof StreamDeltaPayloadSchema>;

export const StreamEndPayloadSchema = z.strictObject({
  stream_id: z.string().min(1),
  conversation_id: z.guid(),
  status: StreamStatusSchema,
  blocks: MessageBlocksSchema,
  plain_text: z.string(),
});
export type StreamEndPayload = z.infer<typeof StreamEndPayloadSchema>;

export const ApprovalRequestPayloadSchema = z.strictObject({
  conversation_id: z.guid(),
  client_msg_id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  target: z.string().optional(),
  diff_preview: z.string().optional(),
  risk_level: RiskLevelSchema.optional(),
  payload: z.record(z.string(), z.json()).optional(),
  expires_at: timestamp.optional(),
  approve_label: z.string().min(1).optional(),
  reject_label: z.string().min(1).optional(),
});
export type ApprovalRequestPayload = z.infer<typeof ApprovalRequestPayloadSchema>;

export const HealthResponseSchema = z.strictObject({
  status: z.literal("ok"),
  db: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const AckResponseSchema = z.strictObject({
  ok: z.literal(true),
});
export type AckResponse = z.infer<typeof AckResponseSchema>;

export const RegisterRequestSchema = z.strictObject({
  username: z.string().regex(new RegExp("^[a-zA-Z0-9_]{3,32}$")).optional(),
  email: z.email(),
  password: z.string().min(1),
  display_name: z.string().min(1),
  invite_code: z.string().min(1).optional(),
  device_name: z.string().optional(),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.strictObject({
  identifier: z.string().min(1),
  password: z.string().min(1),
  device_name: z.string().optional(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const RefreshRequestSchema = z.strictObject({
  refresh_token: z.string().min(1),
});
export type RefreshRequest = z.infer<typeof RefreshRequestSchema>;

export const LogoutRequestSchema = z.strictObject({
  refresh_token: z.string().min(1),
});
export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;

export const AuthResponseSchema = z.strictObject({
  user: UserSchema,
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: timestamp,
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;

export const ChangePasswordRequestSchema = z.strictObject({
  current_password: z.string().min(1),
  new_password: z.string().min(1),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const ListSessionsResponseSchema = z.strictObject({
  sessions: z.array(SessionInfoSchema),
});
export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

export const UpdateProfileRequestSchema = z.strictObject({
  display_name: z.string().min(1).optional(),
  bio: z.string().optional(),
  avatar_url: z.string().optional(),
}).refine((obj) => Object.values(obj).filter((v) => v !== undefined).length >= 1);
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const MeResponseSchema = z.strictObject({
  user: UserSchema,
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const SearchUsersResponseSchema = z.strictObject({
  users: z.array(PublicUserSchema),
});
export type SearchUsersResponse = z.infer<typeof SearchUsersResponseSchema>;

export const ListFriendsResponseSchema = z.strictObject({
  friends: z.array(PublicUserSchema),
});
export type ListFriendsResponse = z.infer<typeof ListFriendsResponseSchema>;

export const UpdateFriendRemarkRequestSchema = z.strictObject({
  remark: z.string(),
});
export type UpdateFriendRemarkRequest = z.infer<typeof UpdateFriendRemarkRequestSchema>;

export const ListFriendRequestsResponseSchema = z.strictObject({
  requests: z.array(FriendRequestSchema),
});
export type ListFriendRequestsResponse = z.infer<typeof ListFriendRequestsResponseSchema>;

export const CreateFriendRequestSchema = z.strictObject({
  addressee_id: z.guid(),
});
export type CreateFriendRequest = z.infer<typeof CreateFriendRequestSchema>;

export const FriendshipResponseSchema = z.strictObject({
  friendship: FriendshipSchema,
});
export type FriendshipResponse = z.infer<typeof FriendshipResponseSchema>;

export const ListConversationsResponseSchema = z.strictObject({
  conversations: z.array(ConversationSchema),
});
export type ListConversationsResponse = z.infer<typeof ListConversationsResponseSchema>;

export const CreateDMRequestSchema = z.strictObject({
  user_id: z.guid(),
});
export type CreateDMRequest = z.infer<typeof CreateDMRequestSchema>;

export const CreateAgentDMRequestSchema = z.strictObject({
  agent_id: z.guid(),
});
export type CreateAgentDMRequest = z.infer<typeof CreateAgentDMRequestSchema>;

export const CreateGroupRequestSchema = z.strictObject({
  title: z.string().min(1),
  members: z.array(ActorSchema).min(1),
  avatar_url: z.string().optional(),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const UpdateConversationRequestSchema = z.strictObject({
  title: z.string().min(1).optional(),
  announcement: z.string().optional(),
  avatar_url: z.string().optional(),
}).refine((obj) => Object.values(obj).filter((v) => v !== undefined).length >= 1);
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequestSchema>;

export const UpdateMemberRoleRequestSchema = z.strictObject({
  role: z.enum(["admin","member"]),
});
export type UpdateMemberRoleRequest = z.infer<typeof UpdateMemberRoleRequestSchema>;

export const TransferOwnerRequestSchema = z.strictObject({
  new_owner_id: z.guid(),
});
export type TransferOwnerRequest = z.infer<typeof TransferOwnerRequestSchema>;

export const UpdateConversationPreferencesRequestSchema = z.strictObject({
  is_pinned: z.boolean().optional(),
  is_muted: z.boolean().optional(),
  hide: z.boolean().optional(),
}).refine((obj) => Object.values(obj).filter((v) => v !== undefined).length >= 1);
export type UpdateConversationPreferencesRequest = z.infer<typeof UpdateConversationPreferencesRequestSchema>;

export const ConversationResponseSchema = z.strictObject({
  conversation: ConversationSchema,
});
export type ConversationResponse = z.infer<typeof ConversationResponseSchema>;

export const AddMembersRequestSchema = z.strictObject({
  members: z.array(ActorSchema).min(1),
});
export type AddMembersRequest = z.infer<typeof AddMembersRequestSchema>;

export const MembersResponseSchema = z.strictObject({
  members: z.array(ConversationMemberSchema),
});
export type MembersResponse = z.infer<typeof MembersResponseSchema>;

export const UpdateAgentPolicyRequestSchema = z.strictObject({
  agent_context_policy: AgentContextPolicySchema,
});
export type UpdateAgentPolicyRequest = z.infer<typeof UpdateAgentPolicyRequestSchema>;

export const MemberResponseSchema = z.strictObject({
  member: ConversationMemberSchema,
});
export type MemberResponse = z.infer<typeof MemberResponseSchema>;

export const ListMessagesResponseSchema = z.strictObject({
  messages: z.array(MessageSchema),
  has_more: z.boolean(),
});
export type ListMessagesResponse = z.infer<typeof ListMessagesResponseSchema>;

export const SendMessageRequestSchema = z.strictObject({
  client_msg_id: z.string().min(1),
  reply_to_message_id: z.guid().optional(),
  blocks: z.array(RichBlockSchema).min(1),
  plain_text: z.string().optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const EditMessageRequestSchema = z.strictObject({
  blocks: z.array(RichBlockSchema).min(1),
  plain_text: z.string().optional(),
});
export type EditMessageRequest = z.infer<typeof EditMessageRequestSchema>;

export const ToggleReactionRequestSchema = z.strictObject({
  emoji: z.string().min(1),
  active: z.boolean(),
});
export type ToggleReactionRequest = z.infer<typeof ToggleReactionRequestSchema>;

export const MessageResponseSchema = z.strictObject({
  message: MessageSchema,
});
export type MessageResponse = z.infer<typeof MessageResponseSchema>;

export const SearchMessagesResponseSchema = z.strictObject({
  hits: z.array(MessageSearchHitSchema),
  total: z.int().min(0).max(9007199254740991),
  has_more: z.boolean(),
});
export type SearchMessagesResponse = z.infer<typeof SearchMessagesResponseSchema>;

export const AttachmentResponseSchema = z.strictObject({
  attachment: AttachmentSchema,
});
export type AttachmentResponse = z.infer<typeof AttachmentResponseSchema>;

export const ListAgentsResponseSchema = z.strictObject({
  agents: z.array(AgentSchema),
});
export type ListAgentsResponse = z.infer<typeof ListAgentsResponseSchema>;

export const CreateAgentRequestSchema = z.strictObject({
  handle: z.string().regex(new RegExp("^[a-z0-9-]+$")),
  display_name: z.string().min(1),
  description: z.string().optional(),
  avatar_url: z.string().optional(),
  mode: AgentModeSchema.optional(),
  capabilities: AgentCapabilitiesSchema.optional(),
});
export type CreateAgentRequest = z.infer<typeof CreateAgentRequestSchema>;

export const AgentTokenResponseSchema = z.strictObject({
  agent: AgentSchema,
  token: z.string().regex(new RegExp("^hjm_ag_[A-Za-z0-9_-]+$")),
});
export type AgentTokenResponse = z.infer<typeof AgentTokenResponseSchema>;

export const UpdateAgentRequestSchema = z.strictObject({
  display_name: z.string().min(1).optional(),
  description: z.string().optional(),
  avatar_url: z.string().optional(),
  capabilities: AgentCapabilitiesSchema.optional(),
  status: z.enum(["active","disabled"]).optional(),
}).refine((obj) => Object.values(obj).filter((v) => v !== undefined).length >= 1);
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequestSchema>;

export const AgentResponseSchema = z.strictObject({
  agent: AgentSchema,
});
export type AgentResponse = z.infer<typeof AgentResponseSchema>;

export const DecideApprovalRequestSchema = z.strictObject({
  decision: ApprovalDecisionSchema,
});
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequestSchema>;

export const ApprovalResponseSchema = z.strictObject({
  approval: ApprovalSchema,
});
export type ApprovalResponse = z.infer<typeof ApprovalResponseSchema>;

export const AdminOverviewResponseSchema = z.strictObject({
  user_count: z.int().min(0).max(9007199254740991),
  online_connections: z.int().min(0).max(9007199254740991),
  online_agents: z.int().min(0).max(9007199254740991),
  messages_today: z.int().min(0).max(9007199254740991),
});
export type AdminOverviewResponse = z.infer<typeof AdminOverviewResponseSchema>;

export const AdminListUsersResponseSchema = z.strictObject({
  users: z.array(UserSchema),
  total: z.int().min(0).max(9007199254740991),
});
export type AdminListUsersResponse = z.infer<typeof AdminListUsersResponseSchema>;

export const UpdateUserStatusRequestSchema = z.strictObject({
  status: UserStatusSchema,
});
export type UpdateUserStatusRequest = z.infer<typeof UpdateUserStatusRequestSchema>;

export const AssignUserChatNoRequestSchema = z.strictObject({
  chat_no: z.string().regex(new RegExp("^[1-9][0-9]{4,11}$")),
});
export type AssignUserChatNoRequest = z.infer<typeof AssignUserChatNoRequestSchema>;

export const UserResponseSchema = z.strictObject({
  user: UserSchema,
});
export type UserResponse = z.infer<typeof UserResponseSchema>;

export const AdminListInvitesResponseSchema = z.strictObject({
  invites: z.array(InviteCodeSchema),
  total: z.int().min(0).max(9007199254740991),
});
export type AdminListInvitesResponse = z.infer<typeof AdminListInvitesResponseSchema>;

export const CreateInviteRequestSchema = z.strictObject({
  max_uses: z.int().min(1).max(2147483647).optional(),
  expires_at: timestamp.optional(),
});
export type CreateInviteRequest = z.infer<typeof CreateInviteRequestSchema>;

export const InviteResponseSchema = z.strictObject({
  invite: InviteCodeSchema,
});
export type InviteResponse = z.infer<typeof InviteResponseSchema>;

export const AdminListAgentsResponseSchema = z.strictObject({
  agents: z.array(AgentSchema),
  total: z.int().min(0).max(9007199254740991),
});
export type AdminListAgentsResponse = z.infer<typeof AdminListAgentsResponseSchema>;

export const AdminListAuditLogsResponseSchema = z.strictObject({
  logs: z.array(AuditLogSchema),
  total: z.int().min(0).max(9007199254740991),
});
export type AdminListAuditLogsResponse = z.infer<typeof AdminListAuditLogsResponseSchema>;

export const UpdateSettingsRequestSchema = z.strictObject({
  registration_mode: RegistrationSettingSchema,
});
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequestSchema>;

export const SettingsResponseSchema = z.strictObject({
  settings: SystemSettingsSchema,
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export const RevokeSessionParamsSchema = z.strictObject({
  id: z.guid(),
});
export type RevokeSessionParams = z.infer<typeof RevokeSessionParamsSchema>;

export const SearchUsersQuerySchema = z.strictObject({
  q: z.string().min(1),
});
export type SearchUsersQuery = z.infer<typeof SearchUsersQuerySchema>;

export const AcceptFriendRequestParamsSchema = z.strictObject({
  id: z.guid(),
});
export type AcceptFriendRequestParams = z.infer<typeof AcceptFriendRequestParamsSchema>;

export const RejectFriendRequestParamsSchema = z.strictObject({
  id: z.guid(),
});
export type RejectFriendRequestParams = z.infer<typeof RejectFriendRequestParamsSchema>;

export const UpdateFriendRemarkParamsSchema = z.strictObject({
  userId: z.guid(),
});
export type UpdateFriendRemarkParams = z.infer<typeof UpdateFriendRemarkParamsSchema>;

export const RemoveFriendParamsSchema = z.strictObject({
  userId: z.guid(),
});
export type RemoveFriendParams = z.infer<typeof RemoveFriendParamsSchema>;

export const BlockUserParamsSchema = z.strictObject({
  userId: z.guid(),
});
export type BlockUserParams = z.infer<typeof BlockUserParamsSchema>;

export const UnblockUserParamsSchema = z.strictObject({
  userId: z.guid(),
});
export type UnblockUserParams = z.infer<typeof UnblockUserParamsSchema>;

export const UpdateConversationParamsSchema = z.strictObject({
  id: z.guid(),
});
export type UpdateConversationParams = z.infer<typeof UpdateConversationParamsSchema>;

export const DisbandGroupParamsSchema = z.strictObject({
  id: z.guid(),
});
export type DisbandGroupParams = z.infer<typeof DisbandGroupParamsSchema>;

export const TransferGroupOwnerParamsSchema = z.strictObject({
  id: z.guid(),
});
export type TransferGroupOwnerParams = z.infer<typeof TransferGroupOwnerParamsSchema>;

export const LeaveConversationParamsSchema = z.strictObject({
  id: z.guid(),
});
export type LeaveConversationParams = z.infer<typeof LeaveConversationParamsSchema>;

export const UpdateConversationPreferencesParamsSchema = z.strictObject({
  id: z.guid(),
});
export type UpdateConversationPreferencesParams = z.infer<typeof UpdateConversationPreferencesParamsSchema>;

export const AddMembersParamsSchema = z.strictObject({
  id: z.guid(),
});
export type AddMembersParams = z.infer<typeof AddMembersParamsSchema>;

export const UpdateMemberRoleParamsSchema = z.strictObject({
  id: z.guid(),
  userId: z.guid(),
});
export type UpdateMemberRoleParams = z.infer<typeof UpdateMemberRoleParamsSchema>;

export const RemoveMemberParamsSchema = z.strictObject({
  id: z.guid(),
  actorKind: ActorKindSchema,
  actorId: z.guid(),
});
export type RemoveMemberParams = z.infer<typeof RemoveMemberParamsSchema>;

export const UpdateAgentPolicyParamsSchema = z.strictObject({
  id: z.guid(),
  agentId: z.guid(),
});
export type UpdateAgentPolicyParams = z.infer<typeof UpdateAgentPolicyParamsSchema>;

export const ListMessagesParamsSchema = z.strictObject({
  id: z.guid(),
});
export type ListMessagesParams = z.infer<typeof ListMessagesParamsSchema>;

export const ListMessagesQuerySchema = z.strictObject({
  after_seq: z.int().min(0).max(9007199254740991).optional(),
  before_seq: z.int().min(1).max(9007199254740991).optional(),
  limit: z.int().min(1).max(100).optional(),
});
export type ListMessagesQuery = z.infer<typeof ListMessagesQuerySchema>;

export const SendMessageParamsSchema = z.strictObject({
  id: z.guid(),
});
export type SendMessageParams = z.infer<typeof SendMessageParamsSchema>;

export const EditMessageParamsSchema = z.strictObject({
  id: z.guid(),
  messageId: z.guid(),
});
export type EditMessageParams = z.infer<typeof EditMessageParamsSchema>;

export const RecallMessageParamsSchema = z.strictObject({
  id: z.guid(),
  messageId: z.guid(),
});
export type RecallMessageParams = z.infer<typeof RecallMessageParamsSchema>;

export const ToggleReactionParamsSchema = z.strictObject({
  id: z.guid(),
  messageId: z.guid(),
});
export type ToggleReactionParams = z.infer<typeof ToggleReactionParamsSchema>;

export const SearchMessagesQuerySchema = z.strictObject({
  q: z.string().min(1),
  conversation_id: z.guid().optional(),
  limit: z.int().min(1).max(50).optional(),
  offset: z.int().min(0).max(9007199254740991).optional(),
});
export type SearchMessagesQuery = z.infer<typeof SearchMessagesQuerySchema>;

export const DownloadAttachmentParamsSchema = z.strictObject({
  id: z.guid(),
});
export type DownloadAttachmentParams = z.infer<typeof DownloadAttachmentParamsSchema>;

export const DownloadAttachmentQuerySchema = z.strictObject({
  exp: z.int().min(0).max(9007199254740991).optional(),
  sig: z.string().optional(),
  download: z.boolean().optional(),
});
export type DownloadAttachmentQuery = z.infer<typeof DownloadAttachmentQuerySchema>;

export const UpdateAgentParamsSchema = z.strictObject({
  id: z.guid(),
});
export type UpdateAgentParams = z.infer<typeof UpdateAgentParamsSchema>;

export const DeleteAgentParamsSchema = z.strictObject({
  id: z.guid(),
});
export type DeleteAgentParams = z.infer<typeof DeleteAgentParamsSchema>;

export const RotateAgentTokenParamsSchema = z.strictObject({
  id: z.guid(),
});
export type RotateAgentTokenParams = z.infer<typeof RotateAgentTokenParamsSchema>;

export const DecideApprovalParamsSchema = z.strictObject({
  id: z.guid(),
});
export type DecideApprovalParams = z.infer<typeof DecideApprovalParamsSchema>;

export const AdminListUsersQuerySchema = z.strictObject({
  q: z.string().min(1).optional(),
  status: UserStatusSchema.optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(9007199254740991).optional(),
});
export type AdminListUsersQuery = z.infer<typeof AdminListUsersQuerySchema>;

export const UpdateUserStatusParamsSchema = z.strictObject({
  id: z.guid(),
});
export type UpdateUserStatusParams = z.infer<typeof UpdateUserStatusParamsSchema>;

export const AssignUserChatNoParamsSchema = z.strictObject({
  id: z.guid(),
});
export type AssignUserChatNoParams = z.infer<typeof AssignUserChatNoParamsSchema>;

export const AdminListInvitesQuerySchema = z.strictObject({
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(9007199254740991).optional(),
});
export type AdminListInvitesQuery = z.infer<typeof AdminListInvitesQuerySchema>;

export const AdminListAgentsQuerySchema = z.strictObject({
  status: AgentStatusSchema.optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(9007199254740991).optional(),
});
export type AdminListAgentsQuery = z.infer<typeof AdminListAgentsQuerySchema>;

export const RevokeAgentParamsSchema = z.strictObject({
  id: z.guid(),
});
export type RevokeAgentParams = z.infer<typeof RevokeAgentParamsSchema>;

export const AdminListAuditLogsQuerySchema = z.strictObject({
  actor_id: z.guid().optional(),
  action: z.string().min(1).optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(9007199254740991).optional(),
});
export type AdminListAuditLogsQuery = z.infer<typeof AdminListAuditLogsQuerySchema>;

export const restOperations = {
  healthz: {
    method: "GET", url: "/api/v1/healthz", status: 200,
    response: HealthResponseSchema,
  },
  register: {
    method: "POST", url: "/api/v1/auth/register", status: 201,
    body: RegisterRequestSchema,
    response: AuthResponseSchema,
  },
  login: {
    method: "POST", url: "/api/v1/auth/login", status: 200,
    body: LoginRequestSchema,
    response: AuthResponseSchema,
  },
  refresh: {
    method: "POST", url: "/api/v1/auth/refresh", status: 200,
    body: RefreshRequestSchema,
    response: AuthResponseSchema,
  },
  logout: {
    method: "POST", url: "/api/v1/auth/logout", status: 200,
    body: LogoutRequestSchema,
    response: AckResponseSchema,
  },
  getMe: {
    method: "GET", url: "/api/v1/auth/me", status: 200,
    response: MeResponseSchema,
  },
  changePassword: {
    method: "POST", url: "/api/v1/auth/password", status: 200,
    body: ChangePasswordRequestSchema,
    response: AckResponseSchema,
  },
  listSessions: {
    method: "GET", url: "/api/v1/auth/sessions", status: 200,
    response: ListSessionsResponseSchema,
  },
  revokeSession: {
    method: "DELETE", url: "/api/v1/auth/sessions/{id}", status: 200,
    path: RevokeSessionParamsSchema,
    response: AckResponseSchema,
  },
  updateProfile: {
    method: "PATCH", url: "/api/v1/users/me", status: 200,
    body: UpdateProfileRequestSchema,
    response: MeResponseSchema,
  },
  searchUsers: {
    method: "GET", url: "/api/v1/users/search", status: 200,
    query: SearchUsersQuerySchema,
    response: SearchUsersResponseSchema,
  },
  listFriends: {
    method: "GET", url: "/api/v1/friends", status: 200,
    response: ListFriendsResponseSchema,
  },
  listFriendRequests: {
    method: "GET", url: "/api/v1/friends/requests", status: 200,
    response: ListFriendRequestsResponseSchema,
  },
  createFriendRequest: {
    method: "POST", url: "/api/v1/friends/requests", status: 201,
    body: CreateFriendRequestSchema,
    response: FriendshipResponseSchema,
  },
  acceptFriendRequest: {
    method: "POST", url: "/api/v1/friends/requests/{id}/accept", status: 200,
    path: AcceptFriendRequestParamsSchema,
    response: FriendshipResponseSchema,
  },
  rejectFriendRequest: {
    method: "POST", url: "/api/v1/friends/requests/{id}/reject", status: 200,
    path: RejectFriendRequestParamsSchema,
    response: FriendshipResponseSchema,
  },
  listBlockedUsers: {
    method: "GET", url: "/api/v1/friends/blocked", status: 200,
    response: ListFriendsResponseSchema,
  },
  updateFriendRemark: {
    method: "PATCH", url: "/api/v1/friends/{userId}/remark", status: 200,
    path: UpdateFriendRemarkParamsSchema,
    body: UpdateFriendRemarkRequestSchema,
    response: AckResponseSchema,
  },
  removeFriend: {
    method: "DELETE", url: "/api/v1/friends/{userId}", status: 200,
    path: RemoveFriendParamsSchema,
    response: AckResponseSchema,
  },
  blockUser: {
    method: "POST", url: "/api/v1/friends/{userId}/block", status: 200,
    path: BlockUserParamsSchema,
    response: AckResponseSchema,
  },
  unblockUser: {
    method: "DELETE", url: "/api/v1/friends/{userId}/block", status: 200,
    path: UnblockUserParamsSchema,
    response: AckResponseSchema,
  },
  listConversations: {
    method: "GET", url: "/api/v1/conversations", status: 200,
    response: ListConversationsResponseSchema,
  },
  createDM: {
    method: "POST", url: "/api/v1/conversations/dm", status: 200,
    body: CreateDMRequestSchema,
    response: ConversationResponseSchema,
  },
  createAgentDM: {
    method: "POST", url: "/api/v1/conversations/agent-dm", status: 200,
    body: CreateAgentDMRequestSchema,
    response: ConversationResponseSchema,
  },
  createGroup: {
    method: "POST", url: "/api/v1/conversations/group", status: 201,
    body: CreateGroupRequestSchema,
    response: ConversationResponseSchema,
  },
  updateConversation: {
    method: "PATCH", url: "/api/v1/conversations/{id}", status: 200,
    path: UpdateConversationParamsSchema,
    body: UpdateConversationRequestSchema,
    response: ConversationResponseSchema,
  },
  disbandGroup: {
    method: "DELETE", url: "/api/v1/conversations/{id}", status: 200,
    path: DisbandGroupParamsSchema,
    response: AckResponseSchema,
  },
  transferGroupOwner: {
    method: "POST", url: "/api/v1/conversations/{id}/transfer-owner", status: 200,
    path: TransferGroupOwnerParamsSchema,
    body: TransferOwnerRequestSchema,
    response: ConversationResponseSchema,
  },
  leaveConversation: {
    method: "POST", url: "/api/v1/conversations/{id}/leave", status: 200,
    path: LeaveConversationParamsSchema,
    response: AckResponseSchema,
  },
  updateConversationPreferences: {
    method: "PATCH", url: "/api/v1/conversations/{id}/preferences", status: 200,
    path: UpdateConversationPreferencesParamsSchema,
    body: UpdateConversationPreferencesRequestSchema,
    response: MemberResponseSchema,
  },
  addMembers: {
    method: "POST", url: "/api/v1/conversations/{id}/members", status: 200,
    path: AddMembersParamsSchema,
    body: AddMembersRequestSchema,
    response: MembersResponseSchema,
  },
  updateMemberRole: {
    method: "PATCH", url: "/api/v1/conversations/{id}/members/{userId}/role", status: 200,
    path: UpdateMemberRoleParamsSchema,
    body: UpdateMemberRoleRequestSchema,
    response: MemberResponseSchema,
  },
  removeMember: {
    method: "DELETE", url: "/api/v1/conversations/{id}/members/{actorKind}/{actorId}", status: 200,
    path: RemoveMemberParamsSchema,
    response: AckResponseSchema,
  },
  updateAgentPolicy: {
    method: "PATCH", url: "/api/v1/conversations/{id}/members/agent/{agentId}/policy", status: 200,
    path: UpdateAgentPolicyParamsSchema,
    body: UpdateAgentPolicyRequestSchema,
    response: MemberResponseSchema,
  },
  listMessages: {
    method: "GET", url: "/api/v1/conversations/{id}/messages", status: 200,
    path: ListMessagesParamsSchema,
    query: ListMessagesQuerySchema,
    response: ListMessagesResponseSchema,
  },
  sendMessage: {
    method: "POST", url: "/api/v1/conversations/{id}/messages", status: 200,
    path: SendMessageParamsSchema,
    body: SendMessageRequestSchema,
    response: MessageResponseSchema,
  },
  editMessage: {
    method: "PATCH", url: "/api/v1/conversations/{id}/messages/{messageId}", status: 200,
    path: EditMessageParamsSchema,
    body: EditMessageRequestSchema,
    response: MessageResponseSchema,
  },
  recallMessage: {
    method: "POST", url: "/api/v1/conversations/{id}/messages/{messageId}/recall", status: 200,
    path: RecallMessageParamsSchema,
    response: MessageResponseSchema,
  },
  toggleReaction: {
    method: "PUT", url: "/api/v1/conversations/{id}/messages/{messageId}/reactions", status: 200,
    path: ToggleReactionParamsSchema,
    body: ToggleReactionRequestSchema,
    response: MessageResponseSchema,
  },
  searchMessages: {
    method: "GET", url: "/api/v1/messages/search", status: 200,
    query: SearchMessagesQuerySchema,
    response: SearchMessagesResponseSchema,
  },
  uploadAttachment: {
    method: "POST", url: "/api/v1/attachments", status: 201,
    contentType: "multipart/form-data",
    response: AttachmentResponseSchema,
  },
  downloadAttachment: {
    method: "GET", url: "/api/v1/attachments/{id}", status: 200,
    path: DownloadAttachmentParamsSchema,
    query: DownloadAttachmentQuerySchema,
    binary: true,
  },
  listAgents: {
    method: "GET", url: "/api/v1/agents", status: 200,
    response: ListAgentsResponseSchema,
  },
  createAgent: {
    method: "POST", url: "/api/v1/agents", status: 201,
    body: CreateAgentRequestSchema,
    response: AgentTokenResponseSchema,
  },
  updateAgent: {
    method: "PATCH", url: "/api/v1/agents/{id}", status: 200,
    path: UpdateAgentParamsSchema,
    body: UpdateAgentRequestSchema,
    response: AgentResponseSchema,
  },
  deleteAgent: {
    method: "DELETE", url: "/api/v1/agents/{id}", status: 200,
    path: DeleteAgentParamsSchema,
    response: AckResponseSchema,
  },
  rotateAgentToken: {
    method: "POST", url: "/api/v1/agents/{id}/rotate-token", status: 200,
    path: RotateAgentTokenParamsSchema,
    response: AgentTokenResponseSchema,
  },
  decideApproval: {
    method: "POST", url: "/api/v1/approvals/{id}/decide", status: 200,
    path: DecideApprovalParamsSchema,
    body: DecideApprovalRequestSchema,
    response: ApprovalResponseSchema,
  },
  adminOverview: {
    method: "GET", url: "/api/v1/admin/overview", status: 200,
    response: AdminOverviewResponseSchema,
  },
  adminListUsers: {
    method: "GET", url: "/api/v1/admin/users", status: 200,
    query: AdminListUsersQuerySchema,
    response: AdminListUsersResponseSchema,
  },
  updateUserStatus: {
    method: "PATCH", url: "/api/v1/admin/users/{id}/status", status: 200,
    path: UpdateUserStatusParamsSchema,
    body: UpdateUserStatusRequestSchema,
    response: UserResponseSchema,
  },
  assignUserChatNo: {
    method: "PATCH", url: "/api/v1/admin/users/{id}/chat-no", status: 200,
    path: AssignUserChatNoParamsSchema,
    body: AssignUserChatNoRequestSchema,
    response: UserResponseSchema,
  },
  adminListInvites: {
    method: "GET", url: "/api/v1/admin/invites", status: 200,
    query: AdminListInvitesQuerySchema,
    response: AdminListInvitesResponseSchema,
  },
  createInvite: {
    method: "POST", url: "/api/v1/admin/invites", status: 201,
    body: CreateInviteRequestSchema,
    response: InviteResponseSchema,
  },
  adminListAgents: {
    method: "GET", url: "/api/v1/admin/agents", status: 200,
    query: AdminListAgentsQuerySchema,
    response: AdminListAgentsResponseSchema,
  },
  revokeAgent: {
    method: "POST", url: "/api/v1/admin/agents/{id}/revoke", status: 200,
    path: RevokeAgentParamsSchema,
    response: AgentResponseSchema,
  },
  adminListAuditLogs: {
    method: "GET", url: "/api/v1/admin/audit-logs", status: 200,
    query: AdminListAuditLogsQuerySchema,
    response: AdminListAuditLogsResponseSchema,
  },
  getSettings: {
    method: "GET", url: "/api/v1/admin/settings", status: 200,
    response: SettingsResponseSchema,
  },
  updateSettings: {
    method: "PATCH", url: "/api/v1/admin/settings", status: 200,
    body: UpdateSettingsRequestSchema,
    response: SettingsResponseSchema,
  },
} as const;

function frame<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({
    type: z.literal(type),
    req_id: z.string().min(1).optional(),
    ts: timestamp,
    payload,
  });
}

export const ClientToServerFrameSchema = z.discriminatedUnion("type", [
  frame("auth", AuthPayloadSchema),
  frame("ping", EmptyPayloadSchema),
  frame("message.send", MessageSendPayloadSchema),
  frame("conversation.sync", ConversationSyncPayloadSchema),
  frame("conversation.read", ConversationReadPayloadSchema),
  frame("typing.update", TypingUpdatePayloadSchema),
  frame("approval.decide", ApprovalDecidePayloadSchema),
]);
export type ClientToServerFrame = z.infer<typeof ClientToServerFrameSchema>;

export const ServerToClientFrameSchema = z.discriminatedUnion("type", [
  frame("auth.ok", AuthOkPayloadSchema),
  frame("pong", EmptyPayloadSchema),
  frame("error", ErrorDetailSchema),
  frame("message.ack", MessageAckPayloadSchema),
  frame("message.created", MessageCreatedPayloadSchema),
  frame("message.updated", MessageUpdatedPayloadSchema),
  frame("message.stream.start", MessageStreamStartPayloadSchema),
  frame("message.stream.delta", MessageStreamDeltaPayloadSchema),
  frame("message.stream.end", MessageStreamEndPayloadSchema),
  frame("conversation.sync.result", ConversationSyncResultPayloadSchema),
  frame("conversation.updated", ConversationUpdatedPayloadSchema),
  frame("conversation.read.updated", ConversationReadUpdatedPayloadSchema),
  frame("typing.updated", TypingUpdatedPayloadSchema),
  frame("presence.updated", PresenceUpdatedPayloadSchema),
  frame("approval.updated", ApprovalUpdatedPayloadSchema),
]);
export type ServerToClientFrame = z.infer<typeof ServerToClientFrameSchema>;

export const ClientWsFrameSchema = z.discriminatedUnion("type", [
  ...ClientToServerFrameSchema.options,
  ...ServerToClientFrameSchema.options,
]);
export type ClientWsFrame = z.infer<typeof ClientWsFrameSchema>;

export const AgentToServerFrameSchema = z.discriminatedUnion("type", [
  frame("agent.auth", AgentAuthPayloadSchema),
  frame("agent.hello", AgentHelloPayloadSchema),
  frame("ping", EmptyPayloadSchema),
  frame("stream.start", StreamStartPayloadSchema),
  frame("stream.delta", StreamDeltaPayloadSchema),
  frame("stream.end", StreamEndPayloadSchema),
  frame("message.send", MessageSendPayloadSchema),
  frame("approval.request", ApprovalRequestPayloadSchema),
]);
export type AgentToServerFrame = z.infer<typeof AgentToServerFrameSchema>;

export const ServerToAgentFrameSchema = z.discriminatedUnion("type", [
  frame("agent.welcome", AgentWelcomePayloadSchema),
  frame("agent.kicked", AgentKickedPayloadSchema),
  frame("pong", EmptyPayloadSchema),
  frame("error", ErrorDetailSchema),
  frame("event.message", EventMessagePayloadSchema),
  frame("event.approval.decided", EventApprovalDecidedPayloadSchema),
]);
export type ServerToAgentFrame = z.infer<typeof ServerToAgentFrameSchema>;

export const AgentWsFrameSchema = z.discriminatedUnion("type", [
  ...AgentToServerFrameSchema.options,
  ...ServerToAgentFrameSchema.options,
]);
export type AgentWsFrame = z.infer<typeof AgentWsFrameSchema>;
