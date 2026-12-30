import type {
  Approval, Conversation, Message, MessageStreamDeltaPayload, ReplyPreview, RichBlock,
} from "@hjm/protocol";

// A local draft has seq 0 until the server assigns the conversation sequence.
export type ChatMessage = Message & { delivery?: "pending" | "failed"; failure?: string };

export interface Timeline {
  messages: ChatMessage[];
  initialized: boolean;
  loading: boolean;
  earlier: boolean;
  hasMore: boolean;
  error: string;
}

export const emptyTimeline: Timeline = {
  messages: [], initialized: false, loading: false, earlier: false, hasMore: false, error: "",
};

export function latestSeq(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const seq = messages[i]?.seq;
    if (seq) return seq;
  }
  return 0;
}

export function hasMessageSeq(messages: ChatMessage[], seq: number): boolean {
  return seq > 0 && messages.some((message) => message.seq === seq);
}

// Live events may arrive for a conversation before its first history page.
// Page from the start of the contiguous tail, not an isolated, older event.
export function historyCursor(messages: ChatMessage[]) {
  let before: number | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const seq = messages[i]?.seq;
    if (!seq) continue;
    if (before && before !== seq + 1) break;
    before = seq;
  }
  return before;
}

export function myMember(conversation: Conversation, userId: string) {
  return conversation.members?.find((m) => m.actor_kind === "human" && m.actor_id === userId);
}

export function isPinned(conversation: Conversation, userId: string): boolean {
  return myMember(conversation, userId)?.is_pinned === true;
}

export function isMuted(conversation: Conversation, userId: string): boolean {
  return myMember(conversation, userId)?.is_muted === true;
}

// PostgreSQL timestamps can distinguish two edits or pins within one millisecond.
function timeKey(value: string) {
  const micros = value.match(/\.\d{3}(\d{1,3})/)?.[1];
  return Date.parse(value) * 1000 + Number(micros?.padEnd(3, "0") ?? 0);
}

export function sortConversations(list: Conversation[], userId: string): Conversation[] {
  return list.map((item) => {
    const member = myMember(item, userId);
    return {
      item, pinned: member?.is_pinned === true,
      pinTime: member?.is_pinned && member.pinned_at ? timeKey(member.pinned_at) : -Infinity,
      recent: timeKey(item.last_message_at ?? item.created_at),
    };
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.pinTime - a.pinTime || b.recent - a.recent)
    .map(({ item }) => item);
}

export function readSeq(conversation: Conversation, userId: string) {
  return myMember(conversation, userId)?.last_read_seq ?? 0;
}

export function unread(conversation: Conversation, userId: string) {
  return Math.max(0, conversation.last_seq - readSeq(conversation, userId));
}

export function totalUnread(conversations: Conversation[], userId: string, includeMuted = false): number {
  return conversations.reduce((total, item) =>
    total + (includeMuted || !isMuted(item, userId) ? unread(item, userId) : 0), 0);
}

export function rowKey(message: ChatMessage) {
  return message.sender_kind === "human" && message.client_msg_id
    ? [message.sender_kind, message.sender_id, message.client_msg_id].join(":")
    : message.id;
}

export function replyPreview({ id, seq, sender_kind, sender_id, plain_text, status }: Message): ReplyPreview {
  return { id, seq, sender_kind, sender_id, plain_text, status };
}

export function blockText(blocks: RichBlock[]) {
  return blocks.flatMap((block) => {
    switch (block.type) {
      case "markdown": return [block.text];
      case "image": return ["[图片] " + block.filename];
      case "file": return ["[文件] " + block.filename];
      default: return [];
    }
  }).join("\n");
}

export function applyApproval(message: ChatMessage, approval: Approval): ChatMessage {
  if (message.id !== approval.message_id || message.conversation_id !== approval.conversation_id) return message;
  const blocks = message.blocks.map((block) =>
    block.type === "action_card" && block.approval_id === approval.id
      ? { ...block, status: approval.status }
      : block,
  );
  return { ...message, blocks };
}

export function withApprovalStatus(message: ChatMessage, approvals: Record<string, Approval>) {
  let next = message;
  for (const block of message.blocks) {
    if (block.type !== "action_card") continue;
    const approval = approvals[block.approval_id];
    if (approval && approval.status !== "pending" && approval.status !== block.status) {
      next = applyApproval(next, approval);
    }
  }
  return next;
}

// A batch can overlap both the live tail and earlier HTTP pages. Only replace
// matching rows. The optimistic key is scoped to its sender, just like in PG.
export function mergeMessages(
  existing: ChatMessage[], incoming: Message[], approvals: Record<string, Approval>,
): ChatMessage[] {
  if (!incoming.length) return existing;
  const rows = existing.slice();
  const ids = new Map(existing.map((row, index) => [row.id, index]));
  const clients = new Map(existing.map((row, index) => [rowKey(row), index]));
  const resolved = new Set<number>();
  for (const row of incoming) {
    const byId = ids.get(row.id);
    const byClient = clients.get(rowKey(row));
    const index = byId ?? byClient ?? rows.length;
    // An echo with a null client_msg_id may precede the ack that ties the
    // server row to its optimistic draft. Keep the server row and draft key.
    if (byClient !== undefined && byClient !== index && rows[byClient]?.delivery) resolved.add(byClient);
    const previous = rows[index];
    if (previous && !previous.delivery) {
      if (row.status === "streaming" && previous.status !== "streaming") continue;
      if (previous.status === "recalled" && row.status !== "recalled") continue;
      // Reactions can change without advancing updated_at. Only a newer edit
      // or a terminal recall takes precedence over a human message snapshot.
      if (row.status !== "recalled" && previous.edited_at &&
        (!row.edited_at || timeKey(row.edited_at) < timeKey(previous.edited_at))) continue;
      if (row.status === previous.status && previous.sender_kind !== "human" &&
        timeKey(row.updated_at) < timeKey(previous.updated_at)) continue;
      if (row.status === "streaming" && previous.blocks.length && !row.blocks.length) continue;
    }
    const next = row.sender_kind === "human" && !row.client_msg_id && previous?.client_msg_id
      ? { ...row, client_msg_id: previous.client_msg_id } : row;
    rows[index] = withApprovalStatus(next, approvals);
    ids.set(row.id, index);
    clients.set(rowKey(next), index);
  }
  // A recall is broadcast for the source message only. Redact cached quotes
  // and any older replies that arrive after the recall.
  for (const [index, row] of rows.entries()) {
    const preview = row.reply_preview;
    if (!preview || (preview.status === "recalled" && !preview.plain_text)) continue;
    const source = ids.get(preview.id);
    if (preview.status === "recalled" || (source !== undefined && rows[source]?.status === "recalled")) {
      rows[index] = { ...row, reply_preview: { ...preview, status: "recalled", plain_text: "" } };
    }
  }
  const merged = resolved.size ? rows.filter((_, index) => !resolved.has(index)) : rows;
  return merged.sort((a, b) => (a.seq || Infinity) - (b.seq || Infinity));
}

export function applyDelta(message: ChatMessage, event: MessageStreamDeltaPayload, ts: string): ChatMessage {
  if (message.status !== "streaming") return message;
  const blocks = message.blocks.slice();
  const index = blocks.findIndex((block) => block.id === event.block_id);
  const old = blocks[index];
  let block: RichBlock;
  if (event.op === "append_markdown") {
    const text = old?.type === "markdown" ? old.text : "";
    block = { type: "markdown", id: event.block_id, text: text + event.delta };
  } else {
    block = { ...event.block, id: event.block_id };
  }
  if (index === -1) blocks.push(block);
  else blocks[index] = block;
  return { ...message, blocks, plain_text: blockText(blocks), updated_at: ts };
}
