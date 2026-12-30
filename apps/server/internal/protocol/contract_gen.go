// Code generated from contracts/ by pnpm --filter @hjm/protocol generate. DO NOT EDIT.
package protocol

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
)

type ToolCallStatus string

const (
	ToolCallStatusPending   ToolCallStatus = "pending"
	ToolCallStatusRunning   ToolCallStatus = "running"
	ToolCallStatusSucceeded ToolCallStatus = "succeeded"
	ToolCallStatusFailed    ToolCallStatus = "failed"
)

type RiskLevel string

const (
	RiskLevelLow    RiskLevel = "low"
	RiskLevelMedium RiskLevel = "medium"
	RiskLevelHigh   RiskLevel = "high"
)

type ApprovalStatus string

const (
	ApprovalStatusPending  ApprovalStatus = "pending"
	ApprovalStatusApproved ApprovalStatus = "approved"
	ApprovalStatusRejected ApprovalStatus = "rejected"
	ApprovalStatusExpired  ApprovalStatus = "expired"
)

type MarkdownBlock struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Text string `json:"text"`
}

type ThinkingBlock struct {
	Type      string   `json:"type"`
	ID        string   `json:"id"`
	Summary   string   `json:"summary"`
	Steps     []string `json:"steps,omitzero"`
	Collapsed *bool    `json:"collapsed,omitzero"`
}

type ToolCallBlock struct {
	Type          string         `json:"type"`
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Status        ToolCallStatus `json:"status"`
	InputPreview  *string        `json:"input_preview,omitzero"`
	OutputPreview *string        `json:"output_preview,omitzero"`
}

type ActionCardBlock struct {
	Type         string         `json:"type"`
	ID           string         `json:"id"`
	ApprovalID   uuid.UUID      `json:"approval_id"`
	Title        string         `json:"title"`
	Description  *string        `json:"description,omitzero"`
	Target       *string        `json:"target,omitzero"`
	DiffPreview  *string        `json:"diff_preview,omitzero"`
	RiskLevel    RiskLevel      `json:"risk_level"`
	Status       ApprovalStatus `json:"status"`
	ApproveLabel *string        `json:"approve_label,omitzero"`
	RejectLabel  *string        `json:"reject_label,omitzero"`
}

type EmbedCardBlock struct {
	Type     string  `json:"type"`
	ID       string  `json:"id"`
	Title    string  `json:"title"`
	Subtitle *string `json:"subtitle,omitzero"`
	Badge    *string `json:"badge,omitzero"`
}

type ImageBlock struct {
	Type         string    `json:"type"`
	ID           string    `json:"id"`
	AttachmentID uuid.UUID `json:"attachment_id"`
	URL          string    `json:"url"`
	Filename     string    `json:"filename"`
	MIMEType     string    `json:"mime_type"`
	SizeBytes    int64     `json:"size_bytes"`
	Width        *int64    `json:"width,omitzero"`
	Height       *int64    `json:"height,omitzero"`
	Alt          *string   `json:"alt,omitzero"`
}

type FileBlock struct {
	Type         string    `json:"type"`
	ID           string    `json:"id"`
	AttachmentID uuid.UUID `json:"attachment_id"`
	URL          string    `json:"url"`
	Filename     string    `json:"filename"`
	MIMEType     string    `json:"mime_type"`
	SizeBytes    int64     `json:"size_bytes"`
}

type RichBlock struct{ Value RichBlockValue }
type RichBlockValue interface{ marshalRichBlock() ([]byte, error) }

func (v RichBlock) MarshalJSON() ([]byte, error) {
	if v.Value == nil {
		return nil, fmt.Errorf("missing RichBlock value")
	}
	return v.Value.marshalRichBlock()
}

func (v *RichBlock) UnmarshalJSON(data []byte) error {
	var tag struct{ Type string }
	if err := json.Unmarshal(data, &tag); err != nil {
		return fmt.Errorf("decode RichBlock tag: %w", err)
	}
	var target RichBlockValue
	switch tag.Type {
	case "markdown":
		target = new(MarkdownBlock)
	case "thinking":
		target = new(ThinkingBlock)
	case "tool_call":
		target = new(ToolCallBlock)
	case "action_card":
		target = new(ActionCardBlock)
	case "embed_card":
		target = new(EmbedCardBlock)
	case "image":
		target = new(ImageBlock)
	case "file":
		target = new(FileBlock)
	default:
		return fmt.Errorf("unknown RichBlock type: %q", tag.Type)
	}
	if err := decodeStrict(data, target); err != nil {
		return fmt.Errorf("decode RichBlock: %w", err)
	}
	v.Value = target
	return nil
}

func (v MarkdownBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "markdown"
	return json.Marshal(v)
}

func (v ThinkingBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "thinking"
	return json.Marshal(v)
}

func (v ToolCallBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "tool_call"
	return json.Marshal(v)
}

func (v ActionCardBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "action_card"
	return json.Marshal(v)
}

func (v EmbedCardBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "embed_card"
	return json.Marshal(v)
}

func (v ImageBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "image"
	return json.Marshal(v)
}

func (v FileBlock) marshalRichBlock() ([]byte, error) {
	v.Type = "file"
	return json.Marshal(v)
}

type MessageBlocks []RichBlock

type ActorKind string

const (
	ActorKindHuman ActorKind = "human"
	ActorKindAgent ActorKind = "agent"
)

type SenderKind string

const (
	SenderKindHuman  SenderKind = "human"
	SenderKindAgent  SenderKind = "agent"
	SenderKindSystem SenderKind = "system"
)

type Role string

const (
	RoleOwner  Role = "owner"
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
)

type UserStatus string

const (
	UserStatusActive    UserStatus = "active"
	UserStatusSuspended UserStatus = "suspended"
)

type RegistrationMode string

const (
	RegistrationModeOpen       RegistrationMode = "open"
	RegistrationModeInviteOnly RegistrationMode = "invite_only"
)

type FriendshipStatus string

const (
	FriendshipStatusPending  FriendshipStatus = "pending"
	FriendshipStatusAccepted FriendshipStatus = "accepted"
	FriendshipStatusRejected FriendshipStatus = "rejected"
	FriendshipStatusBlocked  FriendshipStatus = "blocked"
)

type AgentMode string

const (
	AgentModeReverseWS AgentMode = "reverse_ws"
	AgentModeWebhook   AgentMode = "webhook"
	AgentModeLocalMCP  AgentMode = "local_mcp"
)

type AgentStatus string

const (
	AgentStatusActive   AgentStatus = "active"
	AgentStatusDisabled AgentStatus = "disabled"
	AgentStatusRevoked  AgentStatus = "revoked"
)

type AgentContextPolicy string

const (
	AgentContextPolicyMentionOnly AgentContextPolicy = "mention_only"
	AgentContextPolicyFullChannel AgentContextPolicy = "full_channel"
)

type ConversationKind string

const (
	ConversationKindDM      ConversationKind = "dm"
	ConversationKindGroup   ConversationKind = "group"
	ConversationKindAgentDM ConversationKind = "agent_dm"
)

type MessageStatus string

const (
	MessageStatusStreaming MessageStatus = "streaming"
	MessageStatusFinal     MessageStatus = "final"
	MessageStatusFailed    MessageStatus = "failed"
	MessageStatusRecalled  MessageStatus = "recalled"
)

type AttachmentKind string

const (
	AttachmentKindImage  AttachmentKind = "image"
	AttachmentKindFile   AttachmentKind = "file"
	AttachmentKindAvatar AttachmentKind = "avatar"
)

type StreamStatus string

const (
	StreamStatusFinal  StreamStatus = "final"
	StreamStatusFailed StreamStatus = "failed"
)

type ApprovalDecision string

const (
	ApprovalDecisionApproved ApprovalDecision = "approved"
	ApprovalDecisionRejected ApprovalDecision = "rejected"
)

type ErrorDetail struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitzero"`
}

type APIError struct {
	Error ErrorDetail `json:"error"`
}

type Actor struct {
	ActorKind ActorKind `json:"actor_kind"`
	ActorID   uuid.UUID `json:"actor_id"`
}

type PublicUser struct {
	ID          uuid.UUID `json:"id"`
	ChatNo      string    `json:"chat_no"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	AvatarURL   string    `json:"avatar_url"`
	Bio         *string   `json:"bio,omitzero"`
	Remark      *string   `json:"remark,omitzero"`
}

type User struct {
	ID          uuid.UUID  `json:"id"`
	ChatNo      string     `json:"chat_no"`
	Username    string     `json:"username"`
	DisplayName string     `json:"display_name"`
	AvatarURL   string     `json:"avatar_url"`
	Bio         *string    `json:"bio,omitzero"`
	Email       string     `json:"email"`
	Role        Role       `json:"role"`
	Status      UserStatus `json:"status"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

type RefreshSession struct {
	ID         uuid.UUID  `json:"id"`
	UserID     uuid.UUID  `json:"user_id"`
	DeviceName string     `json:"device_name"`
	ExpiresAt  time.Time  `json:"expires_at"`
	RevokedAt  *time.Time `json:"revoked_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

type SessionInfo struct {
	ID         uuid.UUID `json:"id"`
	DeviceName string    `json:"device_name"`
	ExpiresAt  time.Time `json:"expires_at"`
	CreatedAt  time.Time `json:"created_at"`
	IsCurrent  bool      `json:"is_current"`
}

type InviteCode struct {
	Code      string     `json:"code"`
	CreatedBy uuid.UUID  `json:"created_by"`
	MaxUses   int64      `json:"max_uses"`
	UsedCount int64      `json:"used_count"`
	ExpiresAt *time.Time `json:"expires_at"`
	CreatedAt time.Time  `json:"created_at"`
}

type SystemSetting struct {
	Key       string         `json:"key"`
	Value     map[string]any `json:"value"`
	UpdatedBy *uuid.UUID     `json:"updated_by"`
	UpdatedAt time.Time      `json:"updated_at"`
}

type RegistrationSetting struct {
	Mode RegistrationMode `json:"mode"`
}

type SystemSettings struct {
	RegistrationMode RegistrationSetting `json:"registration_mode"`
}

type Friendship struct {
	ID          uuid.UUID        `json:"id"`
	RequesterID uuid.UUID        `json:"requester_id"`
	AddresseeID uuid.UUID        `json:"addressee_id"`
	Status      FriendshipStatus `json:"status"`
	CreatedAt   time.Time        `json:"created_at"`
	UpdatedAt   time.Time        `json:"updated_at"`
}

type FriendRequest struct {
	Friendship Friendship `json:"friendship"`
	Requester  PublicUser `json:"requester"`
	Addressee  PublicUser `json:"addressee"`
}

type AgentCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

type AgentCapabilities struct {
	Streaming *bool          `json:"streaming,omitzero"`
	Approvals *bool          `json:"approvals,omitzero"`
	Commands  []AgentCommand `json:"commands,omitzero"`
}

type Agent struct {
	ID           uuid.UUID         `json:"id"`
	OwnerUserID  uuid.UUID         `json:"owner_user_id"`
	Handle       string            `json:"handle"`
	DisplayName  string            `json:"display_name"`
	Description  string            `json:"description"`
	AvatarURL    string            `json:"avatar_url"`
	Mode         AgentMode         `json:"mode"`
	Status       AgentStatus       `json:"status"`
	Capabilities AgentCapabilities `json:"capabilities"`
	TokenPrefix  string            `json:"token_prefix"`
	LastSeenAt   *time.Time        `json:"last_seen_at"`
	CreatedAt    time.Time         `json:"created_at"`
	UpdatedAt    time.Time         `json:"updated_at"`
}

type ConversationMember struct {
	ConversationID     uuid.UUID          `json:"conversation_id"`
	ActorKind          ActorKind          `json:"actor_kind"`
	ActorID            uuid.UUID          `json:"actor_id"`
	Role               Role               `json:"role"`
	AgentContextPolicy AgentContextPolicy `json:"agent_context_policy"`
	LastReadSeq        int64              `json:"last_read_seq"`
	JoinedAt           time.Time          `json:"joined_at"`
	IsPinned           *bool              `json:"is_pinned,omitzero"`
	PinnedAt           *time.Time         `json:"pinned_at,omitzero"`
	IsMuted            *bool              `json:"is_muted,omitzero"`
}

type Conversation struct {
	ID            uuid.UUID            `json:"id"`
	Kind          ConversationKind     `json:"kind"`
	GroupNo       *string              `json:"group_no,omitzero"`
	Title         string               `json:"title"`
	AvatarURL     string               `json:"avatar_url"`
	Announcement  *string              `json:"announcement,omitzero"`
	DisbandedAt   *time.Time           `json:"disbanded_at,omitzero"`
	DirectKey     *string              `json:"direct_key"`
	CreatedBy     uuid.UUID            `json:"created_by"`
	LastSeq       int64                `json:"last_seq"`
	LastMessageAt *time.Time           `json:"last_message_at"`
	CreatedAt     time.Time            `json:"created_at"`
	UpdatedAt     time.Time            `json:"updated_at"`
	Members       []ConversationMember `json:"members,omitzero"`
}

type ReactionGroup struct {
	Emoji   string      `json:"emoji"`
	Count   int64       `json:"count"`
	UserIDs []uuid.UUID `json:"user_ids"`
}

type ReplyPreview struct {
	ID         uuid.UUID     `json:"id"`
	Seq        int64         `json:"seq"`
	SenderKind SenderKind    `json:"sender_kind"`
	SenderID   *uuid.UUID    `json:"sender_id"`
	PlainText  string        `json:"plain_text"`
	Status     MessageStatus `json:"status"`
}

type Message struct {
	ID               uuid.UUID       `json:"id"`
	ConversationID   uuid.UUID       `json:"conversation_id"`
	Seq              int64           `json:"seq"`
	SenderKind       SenderKind      `json:"sender_kind"`
	SenderID         *uuid.UUID      `json:"sender_id"`
	ClientMsgID      *string         `json:"client_msg_id"`
	ReplyToMessageID *uuid.UUID      `json:"reply_to_message_id"`
	Status           MessageStatus   `json:"status"`
	Blocks           MessageBlocks   `json:"blocks"`
	PlainText        string          `json:"plain_text"`
	EditedAt         *time.Time      `json:"edited_at,omitzero" db:"-"`
	RecalledAt       *time.Time      `json:"recalled_at,omitzero" db:"-"`
	Reactions        []ReactionGroup `json:"reactions,omitzero" db:"-"`
	ReplyPreview     *ReplyPreview   `json:"reply_preview,omitzero" db:"-"`
	CreatedAt        time.Time       `json:"created_at"`
	UpdatedAt        time.Time       `json:"updated_at"`
}

type MessageSearchHit struct {
	MessageID      uuid.UUID  `json:"message_id"`
	ConversationID uuid.UUID  `json:"conversation_id"`
	Seq            int64      `json:"seq"`
	SenderKind     SenderKind `json:"sender_kind"`
	SenderID       *uuid.UUID `json:"sender_id"`
	PlainText      string     `json:"plain_text"`
	CreatedAt      time.Time  `json:"created_at"`
}

type Attachment struct {
	ID             uuid.UUID      `json:"id"`
	UploaderID     uuid.UUID      `json:"uploader_id"`
	ConversationID *uuid.UUID     `json:"conversation_id"`
	Kind           AttachmentKind `json:"kind"`
	Filename       string         `json:"filename"`
	MIMEType       string         `json:"mime_type"`
	SizeBytes      int64          `json:"size_bytes"`
	Width          *int64         `json:"width"`
	Height         *int64         `json:"height"`
	URL            string         `json:"url"`
	CreatedAt      time.Time      `json:"created_at"`
}

type Approval struct {
	ID             uuid.UUID      `json:"id"`
	MessageID      uuid.UUID      `json:"message_id"`
	ConversationID uuid.UUID      `json:"conversation_id"`
	AgentID        uuid.UUID      `json:"agent_id"`
	Title          string         `json:"title"`
	Description    string         `json:"description"`
	Target         string         `json:"target"`
	DiffPreview    string         `json:"diff_preview"`
	RiskLevel      RiskLevel      `json:"risk_level"`
	Status         ApprovalStatus `json:"status"`
	DecidedBy      *uuid.UUID     `json:"decided_by"`
	DecidedAt      *time.Time     `json:"decided_at"`
	ExpiresAt      *time.Time     `json:"expires_at"`
	CreatedAt      time.Time      `json:"created_at"`
}

type AgentApproval struct {
	ID             uuid.UUID      `json:"id"`
	MessageID      uuid.UUID      `json:"message_id"`
	ConversationID uuid.UUID      `json:"conversation_id"`
	AgentID        uuid.UUID      `json:"agent_id"`
	Title          string         `json:"title"`
	Description    string         `json:"description"`
	Target         string         `json:"target"`
	DiffPreview    string         `json:"diff_preview"`
	RiskLevel      RiskLevel      `json:"risk_level"`
	Status         ApprovalStatus `json:"status"`
	DecidedBy      *uuid.UUID     `json:"decided_by"`
	DecidedAt      *time.Time     `json:"decided_at"`
	ExpiresAt      *time.Time     `json:"expires_at"`
	CreatedAt      time.Time      `json:"created_at"`
	Payload        map[string]any `json:"payload"`
}

type AuditLog struct {
	ID         int64          `json:"id"`
	ActorKind  SenderKind     `json:"actor_kind"`
	ActorID    *uuid.UUID     `json:"actor_id"`
	Action     string         `json:"action"`
	TargetType string         `json:"target_type"`
	TargetID   string         `json:"target_id"`
	Metadata   map[string]any `json:"metadata"`
	IPAddress  string         `json:"ip_address"`
	CreatedAt  time.Time      `json:"created_at"`
}

type EmptyPayload struct {
}

type MessageSendPayload struct {
	ConversationID   uuid.UUID   `json:"conversation_id"`
	ClientMsgID      string      `json:"client_msg_id"`
	ReplyToMessageID *uuid.UUID  `json:"reply_to_message_id,omitzero"`
	Blocks           []RichBlock `json:"blocks"`
	PlainText        *string     `json:"plain_text,omitzero"`
}

type AuthPayload struct {
	AccessToken string `json:"access_token"`
}

type AuthOkPayload struct {
	User         User        `json:"user"`
	OnlineAgents []uuid.UUID `json:"online_agents"`
}

type MessageAckPayload struct {
	MessageID      uuid.UUID `json:"message_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	ClientMsgID    string    `json:"client_msg_id"`
	Seq            int64     `json:"seq"`
}

type MessageCreatedPayload struct {
	Message Message `json:"message"`
}

type MessageUpdatedPayload struct {
	Message Message `json:"message"`
}

type MessageStreamStartPayload struct {
	MessageID      uuid.UUID `json:"message_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	Seq            int64     `json:"seq"`
	SenderKind     ActorKind `json:"sender_kind"`
	SenderID       uuid.UUID `json:"sender_id"`
}

type MessageStreamAppendMarkdown struct {
	MessageID      uuid.UUID `json:"message_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	BlockID        string    `json:"block_id"`
	Op             string    `json:"op"`
	Delta          string    `json:"delta"`
}

type MessageStreamUpsertBlock struct {
	MessageID      uuid.UUID `json:"message_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	BlockID        string    `json:"block_id"`
	Op             string    `json:"op"`
	Block          RichBlock `json:"block"`
}

type MessageStreamDeltaPayload struct {
	Value MessageStreamDeltaPayloadValue
}
type MessageStreamDeltaPayloadValue interface{ marshalMessageStreamDeltaPayload() ([]byte, error) }

func (v MessageStreamDeltaPayload) MarshalJSON() ([]byte, error) {
	if v.Value == nil {
		return nil, fmt.Errorf("missing MessageStreamDeltaPayload value")
	}
	return v.Value.marshalMessageStreamDeltaPayload()
}

func (v *MessageStreamDeltaPayload) UnmarshalJSON(data []byte) error {
	var tag struct{ Op string }
	if err := json.Unmarshal(data, &tag); err != nil {
		return fmt.Errorf("decode MessageStreamDeltaPayload tag: %w", err)
	}
	var target MessageStreamDeltaPayloadValue
	switch tag.Op {
	case "append_markdown":
		target = new(MessageStreamAppendMarkdown)
	case "upsert_block":
		target = new(MessageStreamUpsertBlock)
	default:
		return fmt.Errorf("unknown MessageStreamDeltaPayload op: %q", tag.Op)
	}
	if err := decodeStrict(data, target); err != nil {
		return fmt.Errorf("decode MessageStreamDeltaPayload: %w", err)
	}
	v.Value = target
	return nil
}

func (v MessageStreamAppendMarkdown) marshalMessageStreamDeltaPayload() ([]byte, error) {
	v.Op = "append_markdown"
	return json.Marshal(v)
}

func (v MessageStreamUpsertBlock) marshalMessageStreamDeltaPayload() ([]byte, error) {
	v.Op = "upsert_block"
	return json.Marshal(v)
}

type MessageStreamEndPayload struct {
	MessageID      uuid.UUID     `json:"message_id"`
	ConversationID uuid.UUID     `json:"conversation_id"`
	Status         StreamStatus  `json:"status"`
	Blocks         MessageBlocks `json:"blocks"`
	PlainText      string        `json:"plain_text"`
}

type ConversationSyncPayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	AfterSeq       int64     `json:"after_seq"`
	Limit          int64     `json:"limit"`
}

type ConversationSyncResultPayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	Messages       []Message `json:"messages"`
	HasMore        bool      `json:"has_more"`
}

type ConversationUpdatedPayload struct {
	Conversation Conversation `json:"conversation"`
}

type ConversationReadPayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	ReadSeq        int64     `json:"read_seq"`
}

type ConversationReadUpdatedPayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	ActorKind      ActorKind `json:"actor_kind"`
	ActorID        uuid.UUID `json:"actor_id"`
	ReadSeq        int64     `json:"read_seq"`
}

type TypingUpdatePayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	IsTyping       bool      `json:"is_typing"`
}

type TypingUpdatedPayload struct {
	ConversationID uuid.UUID `json:"conversation_id"`
	ActorKind      ActorKind `json:"actor_kind"`
	ActorID        uuid.UUID `json:"actor_id"`
	IsTyping       bool      `json:"is_typing"`
}

type PresenceUpdatedPayload struct {
	ActorKind ActorKind `json:"actor_kind"`
	ActorID   uuid.UUID `json:"actor_id"`
	Online    bool      `json:"online"`
}

type ApprovalDecidePayload struct {
	ApprovalID uuid.UUID        `json:"approval_id"`
	Decision   ApprovalDecision `json:"decision"`
}

type ApprovalUpdatedPayload struct {
	Approval Approval `json:"approval"`
}

type AgentAuthPayload struct {
	Token string `json:"token"`
}

type AgentHelloPayload struct {
	Capabilities AgentCapabilities `json:"capabilities"`
}

type AgentWelcomePayload struct {
	AgentID uuid.UUID `json:"agent_id"`
}

type AgentKickedPayload struct {
	Reason string `json:"reason"`
}

type EventMessagePayload struct {
	Message         Message   `json:"message"`
	Mentioned       bool      `json:"mentioned"`
	ContextMessages []Message `json:"context_messages"`
}

type EventApprovalDecidedPayload struct {
	ApprovalID uuid.UUID        `json:"approval_id"`
	Decision   ApprovalDecision `json:"decision"`
	DecidedBy  uuid.UUID        `json:"decided_by"`
	Payload    map[string]any   `json:"payload"`
}

type StreamStartPayload struct {
	StreamID         string     `json:"stream_id"`
	ConversationID   uuid.UUID  `json:"conversation_id"`
	ReplyToMessageID *uuid.UUID `json:"reply_to_message_id,omitzero"`
}

type StreamAppendMarkdown struct {
	StreamID       string    `json:"stream_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	BlockID        string    `json:"block_id"`
	Op             string    `json:"op"`
	Delta          string    `json:"delta"`
}

type StreamUpsertBlock struct {
	StreamID       string    `json:"stream_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	BlockID        string    `json:"block_id"`
	Op             string    `json:"op"`
	Block          RichBlock `json:"block"`
}

type StreamDeltaPayload struct{ Value StreamDeltaPayloadValue }
type StreamDeltaPayloadValue interface{ marshalStreamDeltaPayload() ([]byte, error) }

func (v StreamDeltaPayload) MarshalJSON() ([]byte, error) {
	if v.Value == nil {
		return nil, fmt.Errorf("missing StreamDeltaPayload value")
	}
	return v.Value.marshalStreamDeltaPayload()
}

func (v *StreamDeltaPayload) UnmarshalJSON(data []byte) error {
	var tag struct{ Op string }
	if err := json.Unmarshal(data, &tag); err != nil {
		return fmt.Errorf("decode StreamDeltaPayload tag: %w", err)
	}
	var target StreamDeltaPayloadValue
	switch tag.Op {
	case "append_markdown":
		target = new(StreamAppendMarkdown)
	case "upsert_block":
		target = new(StreamUpsertBlock)
	default:
		return fmt.Errorf("unknown StreamDeltaPayload op: %q", tag.Op)
	}
	if err := decodeStrict(data, target); err != nil {
		return fmt.Errorf("decode StreamDeltaPayload: %w", err)
	}
	v.Value = target
	return nil
}

func (v StreamAppendMarkdown) marshalStreamDeltaPayload() ([]byte, error) {
	v.Op = "append_markdown"
	return json.Marshal(v)
}

func (v StreamUpsertBlock) marshalStreamDeltaPayload() ([]byte, error) {
	v.Op = "upsert_block"
	return json.Marshal(v)
}

type StreamEndPayload struct {
	StreamID       string        `json:"stream_id"`
	ConversationID uuid.UUID     `json:"conversation_id"`
	Status         StreamStatus  `json:"status"`
	Blocks         MessageBlocks `json:"blocks"`
	PlainText      string        `json:"plain_text"`
}

type ApprovalRequestPayload struct {
	ConversationID uuid.UUID      `json:"conversation_id"`
	ClientMsgID    string         `json:"client_msg_id"`
	Title          string         `json:"title"`
	Description    *string        `json:"description,omitzero"`
	Target         *string        `json:"target,omitzero"`
	DiffPreview    *string        `json:"diff_preview,omitzero"`
	RiskLevel      *RiskLevel     `json:"risk_level,omitzero"`
	Payload        map[string]any `json:"payload,omitzero"`
	ExpiresAt      *time.Time     `json:"expires_at,omitzero"`
	ApproveLabel   *string        `json:"approve_label,omitzero"`
	RejectLabel    *string        `json:"reject_label,omitzero"`
}

type HealthResponse struct {
	Status string `json:"status"`
	DB     string `json:"db"`
}

type AckResponse struct {
	Ok bool `json:"ok"`
}

type RegisterRequest struct {
	Username    *string `json:"username,omitzero"`
	Email       string  `json:"email"`
	Password    string  `json:"password"`
	DisplayName string  `json:"display_name"`
	InviteCode  *string `json:"invite_code,omitzero"`
	DeviceName  *string `json:"device_name,omitzero"`
}

type LoginRequest struct {
	Identifier string  `json:"identifier"`
	Password   string  `json:"password"`
	DeviceName *string `json:"device_name,omitzero"`
}

type RefreshRequest struct {
	RefreshToken string `json:"refresh_token"`
}

type LogoutRequest struct {
	RefreshToken string `json:"refresh_token"`
}

type AuthResponse struct {
	User         User      `json:"user"`
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token"`
	ExpiresAt    time.Time `json:"expires_at"`
}

type ChangePasswordRequest struct {
	CurrentPassword string `json:"current_password"`
	NewPassword     string `json:"new_password"`
}

type ListSessionsResponse struct {
	Sessions []SessionInfo `json:"sessions"`
}

type UpdateProfileRequest struct {
	DisplayName *string `json:"display_name,omitzero"`
	Bio         *string `json:"bio,omitzero"`
	AvatarURL   *string `json:"avatar_url,omitzero"`
}

type MeResponse struct {
	User User `json:"user"`
}

type SearchUsersResponse struct {
	Users []PublicUser `json:"users"`
}

type ListFriendsResponse struct {
	Friends []PublicUser `json:"friends"`
}

type UpdateFriendRemarkRequest struct {
	Remark string `json:"remark"`
}

type ListFriendRequestsResponse struct {
	Requests []FriendRequest `json:"requests"`
}

type CreateFriendRequest struct {
	AddresseeID uuid.UUID `json:"addressee_id"`
}

type FriendshipResponse struct {
	Friendship Friendship `json:"friendship"`
}

type ListConversationsResponse struct {
	Conversations []Conversation `json:"conversations"`
}

type CreateDMRequest struct {
	UserID uuid.UUID `json:"user_id"`
}

type CreateAgentDMRequest struct {
	AgentID uuid.UUID `json:"agent_id"`
}

type CreateGroupRequest struct {
	Title     string  `json:"title"`
	Members   []Actor `json:"members"`
	AvatarURL *string `json:"avatar_url,omitzero"`
}

type UpdateConversationRequest struct {
	Title        *string `json:"title,omitzero"`
	Announcement *string `json:"announcement,omitzero"`
	AvatarURL    *string `json:"avatar_url,omitzero"`
}

type UpdateMemberRoleRequest struct {
	Role string `json:"role"`
}

type TransferOwnerRequest struct {
	NewOwnerID uuid.UUID `json:"new_owner_id"`
}

type UpdateConversationPreferencesRequest struct {
	IsPinned *bool `json:"is_pinned,omitzero"`
	IsMuted  *bool `json:"is_muted,omitzero"`
	Hide     *bool `json:"hide,omitzero"`
}

type ConversationResponse struct {
	Conversation Conversation `json:"conversation"`
}

type AddMembersRequest struct {
	Members []Actor `json:"members"`
}

type MembersResponse struct {
	Members []ConversationMember `json:"members"`
}

type UpdateAgentPolicyRequest struct {
	AgentContextPolicy AgentContextPolicy `json:"agent_context_policy"`
}

type MemberResponse struct {
	Member ConversationMember `json:"member"`
}

type ListMessagesResponse struct {
	Messages []Message `json:"messages"`
	HasMore  bool      `json:"has_more"`
}

type SendMessageRequest struct {
	ClientMsgID      string      `json:"client_msg_id"`
	ReplyToMessageID *uuid.UUID  `json:"reply_to_message_id,omitzero"`
	Blocks           []RichBlock `json:"blocks"`
	PlainText        *string     `json:"plain_text,omitzero"`
}

type EditMessageRequest struct {
	Blocks    []RichBlock `json:"blocks"`
	PlainText *string     `json:"plain_text,omitzero"`
}

type ToggleReactionRequest struct {
	Emoji  string `json:"emoji"`
	Active bool   `json:"active"`
}

type MessageResponse struct {
	Message Message `json:"message"`
}

type SearchMessagesResponse struct {
	Hits    []MessageSearchHit `json:"hits"`
	Total   int64              `json:"total"`
	HasMore bool               `json:"has_more"`
}

type AttachmentResponse struct {
	Attachment Attachment `json:"attachment"`
}

type ListAgentsResponse struct {
	Agents []Agent `json:"agents"`
}

type CreateAgentRequest struct {
	Handle       string             `json:"handle"`
	DisplayName  string             `json:"display_name"`
	Description  *string            `json:"description,omitzero"`
	AvatarURL    *string            `json:"avatar_url,omitzero"`
	Mode         *AgentMode         `json:"mode,omitzero"`
	Capabilities *AgentCapabilities `json:"capabilities,omitzero"`
}

type AgentTokenResponse struct {
	Agent Agent  `json:"agent"`
	Token string `json:"token"`
}

type UpdateAgentRequest struct {
	DisplayName  *string            `json:"display_name,omitzero"`
	Description  *string            `json:"description,omitzero"`
	AvatarURL    *string            `json:"avatar_url,omitzero"`
	Capabilities *AgentCapabilities `json:"capabilities,omitzero"`
	Status       *string            `json:"status,omitzero"`
}

type AgentResponse struct {
	Agent Agent `json:"agent"`
}

type DecideApprovalRequest struct {
	Decision ApprovalDecision `json:"decision"`
}

type ApprovalResponse struct {
	Approval Approval `json:"approval"`
}

type AdminOverviewResponse struct {
	UserCount         int64 `json:"user_count"`
	OnlineConnections int64 `json:"online_connections"`
	OnlineAgents      int64 `json:"online_agents"`
	MessagesToday     int64 `json:"messages_today"`
}

type AdminListUsersResponse struct {
	Users []User `json:"users"`
	Total int64  `json:"total"`
}

type UpdateUserStatusRequest struct {
	Status UserStatus `json:"status"`
}

type AssignUserChatNoRequest struct {
	ChatNo string `json:"chat_no"`
}

type UserResponse struct {
	User User `json:"user"`
}

type AdminListInvitesResponse struct {
	Invites []InviteCode `json:"invites"`
	Total   int64        `json:"total"`
}

type CreateInviteRequest struct {
	MaxUses   *int64     `json:"max_uses,omitzero"`
	ExpiresAt *time.Time `json:"expires_at,omitzero"`
}

type InviteResponse struct {
	Invite InviteCode `json:"invite"`
}

type AdminListAgentsResponse struct {
	Agents []Agent `json:"agents"`
	Total  int64   `json:"total"`
}

type AdminListAuditLogsResponse struct {
	Logs  []AuditLog `json:"logs"`
	Total int64      `json:"total"`
}

type UpdateSettingsRequest struct {
	RegistrationMode RegistrationSetting `json:"registration_mode"`
}

type SettingsResponse struct {
	Settings SystemSettings `json:"settings"`
}

type RevokeSessionParams struct {
	ID uuid.UUID `json:"id"`
}

type SearchUsersQuery struct {
	Q string `json:"q"`
}

type AcceptFriendRequestParams struct {
	ID uuid.UUID `json:"id"`
}

type RejectFriendRequestParams struct {
	ID uuid.UUID `json:"id"`
}

type UpdateFriendRemarkParams struct {
	UserID uuid.UUID `json:"userId"`
}

type RemoveFriendParams struct {
	UserID uuid.UUID `json:"userId"`
}

type BlockUserParams struct {
	UserID uuid.UUID `json:"userId"`
}

type UnblockUserParams struct {
	UserID uuid.UUID `json:"userId"`
}

type UpdateConversationParams struct {
	ID uuid.UUID `json:"id"`
}

type DisbandGroupParams struct {
	ID uuid.UUID `json:"id"`
}

type TransferGroupOwnerParams struct {
	ID uuid.UUID `json:"id"`
}

type LeaveConversationParams struct {
	ID uuid.UUID `json:"id"`
}

type UpdateConversationPreferencesParams struct {
	ID uuid.UUID `json:"id"`
}

type AddMembersParams struct {
	ID uuid.UUID `json:"id"`
}

type UpdateMemberRoleParams struct {
	ID     uuid.UUID `json:"id"`
	UserID uuid.UUID `json:"userId"`
}

type RemoveMemberParams struct {
	ID        uuid.UUID `json:"id"`
	ActorKind ActorKind `json:"actorKind"`
	ActorID   uuid.UUID `json:"actorId"`
}

type UpdateAgentPolicyParams struct {
	ID      uuid.UUID `json:"id"`
	AgentID uuid.UUID `json:"agentId"`
}

type ListMessagesParams struct {
	ID uuid.UUID `json:"id"`
}

type ListMessagesQuery struct {
	AfterSeq  *int64 `json:"after_seq,omitzero"`
	BeforeSeq *int64 `json:"before_seq,omitzero"`
	Limit     *int64 `json:"limit,omitzero"`
}

type SendMessageParams struct {
	ID uuid.UUID `json:"id"`
}

type EditMessageParams struct {
	ID        uuid.UUID `json:"id"`
	MessageID uuid.UUID `json:"messageId"`
}

type RecallMessageParams struct {
	ID        uuid.UUID `json:"id"`
	MessageID uuid.UUID `json:"messageId"`
}

type ToggleReactionParams struct {
	ID        uuid.UUID `json:"id"`
	MessageID uuid.UUID `json:"messageId"`
}

type SearchMessagesQuery struct {
	Q              string     `json:"q"`
	ConversationID *uuid.UUID `json:"conversation_id,omitzero"`
	Limit          *int64     `json:"limit,omitzero"`
	Offset         *int64     `json:"offset,omitzero"`
}

type DownloadAttachmentParams struct {
	ID uuid.UUID `json:"id"`
}

type DownloadAttachmentQuery struct {
	Exp      *int64  `json:"exp,omitzero"`
	Sig      *string `json:"sig,omitzero"`
	Download *bool   `json:"download,omitzero"`
}

type UpdateAgentParams struct {
	ID uuid.UUID `json:"id"`
}

type DeleteAgentParams struct {
	ID uuid.UUID `json:"id"`
}

type RotateAgentTokenParams struct {
	ID uuid.UUID `json:"id"`
}

type DecideApprovalParams struct {
	ID uuid.UUID `json:"id"`
}

type AdminListUsersQuery struct {
	Q      *string     `json:"q,omitzero"`
	Status *UserStatus `json:"status,omitzero"`
	Limit  *int64      `json:"limit,omitzero"`
	Offset *int64      `json:"offset,omitzero"`
}

type UpdateUserStatusParams struct {
	ID uuid.UUID `json:"id"`
}

type AssignUserChatNoParams struct {
	ID uuid.UUID `json:"id"`
}

type AdminListInvitesQuery struct {
	Limit  *int64 `json:"limit,omitzero"`
	Offset *int64 `json:"offset,omitzero"`
}

type AdminListAgentsQuery struct {
	Status *AgentStatus `json:"status,omitzero"`
	Limit  *int64       `json:"limit,omitzero"`
	Offset *int64       `json:"offset,omitzero"`
}

type RevokeAgentParams struct {
	ID uuid.UUID `json:"id"`
}

type AdminListAuditLogsQuery struct {
	ActorID *uuid.UUID `json:"actor_id,omitzero"`
	Action  *string    `json:"action,omitzero"`
	Limit   *int64     `json:"limit,omitzero"`
	Offset  *int64     `json:"offset,omitzero"`
}

func (e Envelope) DecodeClientToServer() (any, error) {
	var target any
	switch e.Type {
	case ClientAuth:
		target = new(AuthPayload)
	case ClientPing:
		target = new(EmptyPayload)
	case ClientMessageSend:
		target = new(MessageSendPayload)
	case ClientConversationSync:
		target = new(ConversationSyncPayload)
	case ClientConversationRead:
		target = new(ConversationReadPayload)
	case ClientTypingUpdate:
		target = new(TypingUpdatePayload)
	case ClientApprovalDecide:
		target = new(ApprovalDecidePayload)
	default:
		return nil, fmt.Errorf("unknown ClientToServer frame: %q", e.Type)
	}
	if err := decodeStrict(e.Payload, target); err != nil {
		return nil, fmt.Errorf("decode %s payload: %w", e.Type, err)
	}
	return target, nil
}

func (e Envelope) DecodeServerToClient() (any, error) {
	var target any
	switch e.Type {
	case ClientAuthOk:
		target = new(AuthOkPayload)
	case ClientPong:
		target = new(EmptyPayload)
	case ClientError:
		target = new(ErrorDetail)
	case ClientMessageAck:
		target = new(MessageAckPayload)
	case ClientMessageCreated:
		target = new(MessageCreatedPayload)
	case ClientMessageUpdated:
		target = new(MessageUpdatedPayload)
	case ClientMessageStreamStart:
		target = new(MessageStreamStartPayload)
	case ClientMessageStreamDelta:
		target = new(MessageStreamDeltaPayload)
	case ClientMessageStreamEnd:
		target = new(MessageStreamEndPayload)
	case ClientConversationSyncResult:
		target = new(ConversationSyncResultPayload)
	case ClientConversationUpdated:
		target = new(ConversationUpdatedPayload)
	case ClientConversationReadUpdated:
		target = new(ConversationReadUpdatedPayload)
	case ClientTypingUpdated:
		target = new(TypingUpdatedPayload)
	case ClientPresenceUpdated:
		target = new(PresenceUpdatedPayload)
	case ClientApprovalUpdated:
		target = new(ApprovalUpdatedPayload)
	default:
		return nil, fmt.Errorf("unknown ServerToClient frame: %q", e.Type)
	}
	if err := decodeStrict(e.Payload, target); err != nil {
		return nil, fmt.Errorf("decode %s payload: %w", e.Type, err)
	}
	return target, nil
}

const (
	ClientAuth                    = "auth"
	ClientPing                    = "ping"
	ClientMessageSend             = "message.send"
	ClientConversationSync        = "conversation.sync"
	ClientConversationRead        = "conversation.read"
	ClientTypingUpdate            = "typing.update"
	ClientApprovalDecide          = "approval.decide"
	ClientAuthOk                  = "auth.ok"
	ClientPong                    = "pong"
	ClientError                   = "error"
	ClientMessageAck              = "message.ack"
	ClientMessageCreated          = "message.created"
	ClientMessageUpdated          = "message.updated"
	ClientMessageStreamStart      = "message.stream.start"
	ClientMessageStreamDelta      = "message.stream.delta"
	ClientMessageStreamEnd        = "message.stream.end"
	ClientConversationSyncResult  = "conversation.sync.result"
	ClientConversationUpdated     = "conversation.updated"
	ClientConversationReadUpdated = "conversation.read.updated"
	ClientTypingUpdated           = "typing.updated"
	ClientPresenceUpdated         = "presence.updated"
	ClientApprovalUpdated         = "approval.updated"
)

func (e Envelope) DecodeAgentToServer() (any, error) {
	var target any
	switch e.Type {
	case AgentAuth:
		target = new(AgentAuthPayload)
	case AgentHello:
		target = new(AgentHelloPayload)
	case AgentPing:
		target = new(EmptyPayload)
	case AgentStreamStart:
		target = new(StreamStartPayload)
	case AgentStreamDelta:
		target = new(StreamDeltaPayload)
	case AgentStreamEnd:
		target = new(StreamEndPayload)
	case AgentMessageSend:
		target = new(MessageSendPayload)
	case AgentApprovalRequest:
		target = new(ApprovalRequestPayload)
	default:
		return nil, fmt.Errorf("unknown AgentToServer frame: %q", e.Type)
	}
	if err := decodeStrict(e.Payload, target); err != nil {
		return nil, fmt.Errorf("decode %s payload: %w", e.Type, err)
	}
	return target, nil
}

func (e Envelope) DecodeServerToAgent() (any, error) {
	var target any
	switch e.Type {
	case AgentWelcome:
		target = new(AgentWelcomePayload)
	case AgentKicked:
		target = new(AgentKickedPayload)
	case AgentPong:
		target = new(EmptyPayload)
	case AgentError:
		target = new(ErrorDetail)
	case AgentEventMessage:
		target = new(EventMessagePayload)
	case AgentEventApprovalDecided:
		target = new(EventApprovalDecidedPayload)
	default:
		return nil, fmt.Errorf("unknown ServerToAgent frame: %q", e.Type)
	}
	if err := decodeStrict(e.Payload, target); err != nil {
		return nil, fmt.Errorf("decode %s payload: %w", e.Type, err)
	}
	return target, nil
}

const (
	AgentAuth                 = "agent.auth"
	AgentHello                = "agent.hello"
	AgentPing                 = "ping"
	AgentStreamStart          = "stream.start"
	AgentStreamDelta          = "stream.delta"
	AgentStreamEnd            = "stream.end"
	AgentMessageSend          = "message.send"
	AgentApprovalRequest      = "approval.request"
	AgentWelcome              = "agent.welcome"
	AgentKicked               = "agent.kicked"
	AgentPong                 = "pong"
	AgentError                = "error"
	AgentEventMessage         = "event.message"
	AgentEventApprovalDecided = "event.approval.decided"
)
