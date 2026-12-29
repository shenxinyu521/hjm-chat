import type {
  Approval, Conversation, Message, MessageStreamDeltaPayload, RichBlock,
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

export function readSeq(conversation: Conversation, userId: string) {
  return conversation.members?.find((m) => m.actor_kind === "human" && m.actor_id === userId)?.last_read_seq ?? 0;
}

export function unread(conversation: Conversation, userId: string) {
  return Math.max(0, conversation.last_seq - readSeq(conversation, userId));
}

export function rowKey(message: ChatMessage) {
  return message.sender_kind === "human" && message.client_msg_id
    ? [message.sender_kind, message.sender_id, message.client_msg_id].join(":")
    : message.id;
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
      if (row.status === previous.status && previous.sender_kind !== "human" &&
        Date.parse(row.updated_at) < Date.parse(previous.updated_at)) continue;
      if (row.status === "streaming" && previous.blocks.length && !row.blocks.length) continue;
    }
    const next = row.sender_kind === "human" && !row.client_msg_id && previous?.client_msg_id
      ? { ...row, client_msg_id: previous.client_msg_id } : row;
    rows[index] = withApprovalStatus(next, approvals);
    ids.set(row.id, index);
    clients.set(rowKey(next), index);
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
  const plain_text = blocks.flatMap((item) => item.type === "markdown" ? [item.text] : []).join("\n");
  return { ...message, blocks, plain_text, updated_at: ts };
}
