import type {
  Actor, AgentContextPolicy, Approval, ApprovalDecision, Conversation, ConversationMember,
  Message, MessageResponse, RichBlock, ServerToClientFrame, TypingUpdatedPayload,
  UpdateConversationPreferencesRequest, UpdateConversationRequest,
} from "@hjm/protocol";
import { create } from "zustand";
import { ApiError, detailText, errorText } from "../api/httpClient";
import { WsClient, type ConnectionStatus } from "../api/wsClient";
import {
  clearUserCache, readCachedConversations, readCachedMessages, writeCachedConversations, writeCachedMessages,
} from "../lib/localCache";
import { api, useAuthStore } from "./authStore";
import { useSearchStore } from "./searchStore";
import { useSocialStore } from "./socialStore";
import {
  applyApproval, applyDelta, blockText, emptyTimeline, historyCursor, latestSeq, mergeMessages, readSeq,
  replyPreview, sortConversations, withApprovalStatus, type ChatMessage, type Timeline,
} from "./timeline";

interface DecisionState {
  pending: boolean;
  error?: string;
}

interface ChatState {
  userId: string;
  connection: ConnectionStatus;
  notice: string;
  conversations: Conversation[];
  activeId: string | null;
  highlightedMessageId: string | null;
  lastIncoming: Message | null;
  loading: boolean;
  listError: string;
  timelines: Record<string, Timeline>;
  onlineUsers: Set<string>;
  onlineAgents: Set<string>;
  typing: Record<string, TypingUpdatedPayload[]>;
  approvals: Record<string, Approval>;
  decisions: Record<string, DecisionState>;
  drafts: Record<string, string>;
  replyTo: Record<string, ChatMessage | undefined>;
  start(userId: string): void;
  reset(): void;
  clearCache(userId: string): Promise<void>;
  resume(): void;
  loadConversations(): Promise<void>;
  select(id: string): void;
  enter(conversation: Conversation): void;
  loadMessages(id: string, earlier?: boolean): Promise<void>;
  jumpToMessage(conversationId: string, messageId: string, seq: number): Promise<boolean>;
  setHighlightedMessage(id: string | null): void;
  sync(id: string, after?: number): void;
  markRead(id: string): void;
  send(id: string, text: string): void;
  sendBlocks(id: string, blocks: RichBlock[], plainText?: string): void;
  retry(id: string, clientId: string): void;
  setDraft(id: string, text: string): void;
  setReplyTo(id: string, message: ChatMessage | null): void;
  editMessage(conversationId: string, messageId: string, text: string): Promise<Message>;
  recallMessage(conversationId: string, messageId: string): Promise<Message>;
  toggleReaction(conversationId: string, messageId: string, emoji: string): Promise<Message>;
  setTyping(id: string, typing: boolean): void;
  decide(approvalId: string, decision: ApprovalDecision): Promise<void>;
  addMembers(id: string, members: Actor[]): Promise<void>;
  removeMember(id: string, actor: Actor): Promise<void>;
  changePolicy(id: string, agentId: string, policy: AgentContextPolicy): Promise<void>;
  updateConversation(id: string, body: UpdateConversationRequest): Promise<Conversation>;
  updateMemberRole(id: string, userId: string, role: "admin" | "member"): Promise<void>;
  transferOwner(id: string, newOwnerId: string): Promise<Conversation>;
  leaveGroup(id: string): Promise<void>;
  disbandGroup(id: string): Promise<void>;
  updatePreferences(id: string, body: UpdateConversationPreferencesRequest): Promise<void>;
  receive(frame: ServerToClientFrame): void;
}

function initialState() {
  return {
    userId: "", connection: "offline" as const, notice: "", conversations: [], activeId: null,
    highlightedMessageId: null, lastIncoming: null as Message | null,
    loading: false, listError: "", timelines: {}, onlineUsers: new Set<string>(), onlineAgents: new Set<string>(),
    typing: {}, approvals: {}, decisions: {}, drafts: {}, replyTo: {},
  };
}

export const socket: WsClient = new WsClient({
  token: () => useAuthStore.getState().session?.access_token,
  renew: (access) => api.renew(access),
  onStatus: (connection) => {
    useChatStore.setState(connection === "connected"
      ? { connection, notice: "" }
      : { connection, onlineUsers: new Set(), onlineAgents: new Set(), typing: {} });
  },
  onFrame: (frame) => useChatStore.getState().receive(frame),
  onResume: () => useChatStore.getState().resume(),
});

function sameActor(a: Actor, b: Actor) {
  return a.actor_id === b.actor_id && a.actor_kind === b.actor_kind;
}

function mergeMember(previous: ConversationMember | undefined, member: ConversationMember) {
  if (!previous) return member;
  const next = { ...previous, ...member, last_read_seq: Math.max(previous.last_read_seq, member.last_read_seq) };
  if (member.is_pinned === false) next.pinned_at = null;
  return next;
}

function updateMembers(list: ConversationMember[], changes: ConversationMember[]) {
  const result = [...list];
  for (const member of changes) {
    const i = result.findIndex((entry) => sameActor(entry, member));
    if (i < 0) result.push(member);
    else result[i] = mergeMember(result[i], member);
  }
  return result;
}

function mergeConversation(previous: Conversation | undefined, item: Conversation): Conversation {
  if (!previous) return item;
  const newer = previous.last_seq > item.last_seq;
  return {
    ...previous, ...item,
    last_seq: Math.max(previous.last_seq, item.last_seq),
    last_message_at: newer ? previous.last_message_at : item.last_message_at,
    disbanded_at: item.disbanded_at ?? previous.disbanded_at,
    members: item.members?.map((m) => mergeMember(previous.members?.find((old) => sameActor(old, m)), m))
      ?? previous.members,
  };
}

const pageSize = 40;

export const useChatStore = create<ChatState>((set, get) => {
  let epoch = 0;
  let listVersion = 0;
  let jumpVersion = 0;
  let cacheVersion = 0;
  const cacheTimers = new Map<string | undefined, number>();
  let connectedOnce = false;
  let agentRefresh: number | undefined;
  const hidden = new Map<string, { room: Conversation; through: number }>();
  const changedDuringLoad = new Set<string>();
  const syncAfterHistory = new Set<string>();
  const typingTimers = new Map<string, number>();
  const sends = new Map<string, { id: string; timer: number }>();
  const reactions = new Map<string, Promise<Message>>();
  const decisions = new Map<string, { approvalId: string; room: string | null; timer: number }>();

  function timeline(id: string) {
    return get().timelines[id] ?? emptyTimeline;
  }

  // A single timer per room coalesces history, WS and streaming updates.
  // The undefined key is the conversation list, independent of message writes.
  function writeCache(id?: string) {
    cacheTimers.delete(id);
    const { userId, conversations } = get();
    if (!userId) return;
    if (id === undefined) void writeCachedConversations(userId, conversations);
    else void writeCachedMessages(userId, id, timeline(id).messages.filter((row) => row.seq > 0));
  }

  function cacheLater(id?: string) {
    // A lone live event or a search window must not replace a cached history page.
    if (!get().userId || (id !== undefined && !timeline(id).initialized)) return;
    window.clearTimeout(cacheTimers.get(id));
    cacheTimers.set(id, window.setTimeout(() => writeCache(id), 120));
  }

  function stopCache(flush: boolean) {
    cacheVersion++;
    for (const [id, timer] of cacheTimers) {
      window.clearTimeout(timer);
      if (flush) writeCache(id);
    }
    cacheTimers.clear();
  }

  async function hydrateConversations(userId: string) {
    const login = epoch;
    const version = listVersion;
    const cache = cacheVersion;
    const rooms = await readCachedConversations(userId);
    const state = get();
    if (login !== epoch || cache !== cacheVersion || version !== listVersion || userId !== state.userId ||
      !rooms.length || state.conversations.length || (!state.loading && !state.listError)) return;
    const conversations = sortConversations(rooms, userId);
    const activeId = conversations[0]!.id;
    set({ conversations, activeId });
    void get().loadMessages(activeId);
  }

  async function hydrateMessages(userId: string, id: string) {
    const login = epoch;
    const cache = cacheVersion;
    const messages = await readCachedMessages(userId, id);
    const current = timeline(id);
    if (login !== epoch || cache !== cacheVersion || userId !== get().userId ||
      !messages.length || current.initialized || current.messages.length) return;
    // A cache hit is provisional. Only the HTTP snapshot initializes pagination.
    patch(id, { messages: mergeMessages([], messages, get().approvals) });
  }

  function patch(id: string, fields: Partial<Timeline>) {
    set((state) => ({ timelines: {
      ...state.timelines, [id]: { ...timeline(id), ...fields },
    } }));
  }

  function changeConversation(id: string, update: (item: Conversation) => Conversation, reorder = false) {
    const saved = hidden.get(id);
    if (saved) {
      saved.room = update(saved.room);
      return;
    }
    const { conversations, userId, loading } = get();
    const index = conversations.findIndex((item) => item.id === id);
    if (index < 0) return;
    if (reorder && loading) changedDuringLoad.add(id);
    const next = conversations.slice();
    next[index] = update(conversations[index]!);
    set({ conversations: reorder ? sortConversations(next, userId) : next });
    cacheLater();
  }

  function applyConversation(item: Conversation) {
    changeConversation(item.id, (old) => mergeConversation(old, item), true);
  }

  function removeConversation(id: string) {
    listVersion++;
    set((state) => ({
      conversations: state.conversations.filter((item) => item.id !== id),
      activeId: state.activeId === id ? null : state.activeId,
      highlightedMessageId: state.activeId === id ? null : state.highlightedMessageId,
      loading: false,
      replyTo: { ...state.replyTo, [id]: undefined },
    }));
    cacheLater();
  }

  // Explicitly unhiding a room bypasses the new-message cutoff.
  function restoreHidden(id: string, seq?: number) {
    const saved = hidden.get(id);
    if (!saved || (seq !== undefined && seq <= saved.through)) return;
    hidden.delete(id);
    if (get().loading) changedDuringLoad.add(id);
    return saved.room;
  }

  function replaceRow(id: string, messageId: string, update: (message: ChatMessage) => ChatMessage) {
    const messages = timeline(id).messages;
    const index = messages.findIndex((item) => item.id === messageId);
    const message = messages[index];
    if (!message) return;
    const next = update(message);
    if (next === message) return;
    const rows = messages.slice();
    rows[index] = next;
    patch(id, { messages: rows });
    if (next.seq > 0) cacheLater(id);
  }

  function clearSend(clientId: string) {
    window.clearTimeout(sends.get(clientId)?.timer);
    sends.delete(clientId);
  }

  function merge(id: string, incoming: Message[], fields?: Partial<Timeline>, cache = cacheVersion) {
    const batch = incoming.filter((message) => message.conversation_id === id);
    for (const message of batch) {
      if (message.client_msg_id && message.sender_kind === "human" && message.sender_id === get().userId) {
        clearSend(message.client_msg_id);
      }
      for (const block of message.blocks) {
        if (block.type === "action_card" && block.status !== "pending") finishApproval(block.approval_id);
      }
    }
    const current = timeline(id);
    const messages = mergeMessages(current.messages, batch, get().approvals);
    const latest = batch.reduce<Message | undefined>((last, row) => !last || row.seq > last.seq ? row : last, undefined);
    const { userId, replyTo, conversations: previousRooms } = get();
    let conversations = previousRooms;
    const restored = latest && restoreHidden(id, latest.seq);
    const known = restored ?? conversations.find((c) => c.id === id);
    // An ack supplies seq first. The server echo can then correct the local draft time.
    if (latest && known) {
      const newer = latest.seq > known.last_seq ||
        (latest.seq === known.last_seq && latest.created_at !== known.last_message_at);
      if (newer || restored) {
        const room = newer ? { ...known, last_seq: latest.seq, last_message_at: latest.created_at } : known;
        const rooms = restored ? [...conversations, room] : conversations.map((c) => c.id === id ? room : c);
        conversations = sortConversations(rooms, userId);
      }
    }
    const selected = replyTo[id];
    const target = selected && messages.find((row) => row.id === selected.id);
    set((state) => ({
      conversations,
      replyTo: target && target !== selected ? { ...replyTo, [id]: target } : replyTo,
      timelines: { ...state.timelines, [id]: { ...current, ...fields, messages } },
    }));
    // A request started before explicit cache removal may still update the
    // current view, but must not put the erased data back on disk.
    if (cache !== cacheVersion) return;
    if (conversations !== previousRooms) cacheLater();
    if (batch.length || fields?.initialized) cacheLater(id);
  }

  function mergeLive(message: Message) {
    const id = message.conversation_id;
    const current = timeline(id);
    const previous = latestSeq(current.messages);
    merge(id, [message]);
    const { conversations, userId, loading } = get();
    if (userId && !loading && !hidden.has(id) && !conversations.some((item) => item.id === id)) {
      void get().loadConversations();
    }
    if (current.initialized && message.seq > previous + 1) get().sync(id, previous);
  }

  async function applyMessageChange(id: string, request: Promise<MessageResponse>) {
    const version = epoch;
    const cache = cacheVersion;
    const { message } = await request;
    if (version === epoch) merge(id, [message], undefined, cache);
    return message;
  }

  // A stream can finish or another member can decide a card without advancing
  // last_seq. Re-read just the affected ranges, including rows above page one.
  async function reconcile(id: string, approvalId?: string) {
    const version = epoch;
    const cache = cacheVersion;
    const mutable = timeline(id).messages.filter((row) => (!approvalId && row.status === "streaming")
      || row.blocks.some((block) => block.type === "action_card" && block.status === "pending"
        && (!approvalId || block.approval_id === approvalId)));
    const keys = new Set(mutable.map((row) => row.id));
    try {
      for (let i = 0; i < mutable.length; i++) {
        const first = mutable[i]!.seq;
        while (i + 1 < mutable.length && mutable[i + 1]!.seq - first < 100) i++;
        const result = await api.request("listMessages", {
          path: { id }, query: { after_seq: first - 1, limit: mutable[i]!.seq - first + 1 },
        });
        if (version !== epoch) return;
        merge(id, result.messages.filter((m) => keys.has(m.id)), undefined, cache);
      }
    } catch (error) {
      if (version === epoch && get().activeId === id) set({ notice: "暂时无法确认消息状态，" + errorText(error) });
    }
  }

  function sendFailed(clientId: string, failure: string) {
    const pending = sends.get(clientId);
    if (!pending) return;
    clearSend(clientId);
    replaceRow(pending.id, clientId, (row) => ({ ...row, delivery: "failed", failure }));
  }

  function transmit(message: ChatMessage) {
    const { conversation_id, client_msg_id, blocks, plain_text, reply_to_message_id } = message;
    if (!client_msg_id || sends.has(client_msg_id)) return;
    const timer = window.setTimeout(() => sendFailed(client_msg_id, "确认超时"), 12_000);
    sends.set(client_msg_id, { id: conversation_id, timer });
    const sent = socket.send({
      type: "message.send", req_id: client_msg_id,
      payload: {
        conversation_id, client_msg_id, blocks, plain_text,
        ...(reply_to_message_id && { reply_to_message_id }),
      },
    });
    if (!sent) sendFailed(client_msg_id, "连接不可用");
  }

  function setDecision(approvalId: string, value: DecisionState) {
    set((state) => ({ decisions: { ...state.decisions, [approvalId]: value } }));
  }

  function finishDecision(req: string, error?: string, code?: string) {
    const pending = decisions.get(req);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    decisions.delete(req);
    setDecision(pending.approvalId, { pending: false, error });
    // A conflict is authoritative even if its broadcast was missed. Fetch the
    // card from the original room without submitting the decision again.
    if (pending.room && (code === "approval_expired" || code === "approval_already_decided")) {
      void reconcile(pending.room, pending.approvalId);
    }
  }

  function finishApproval(id: string) {
    for (const [req, pending] of decisions) {
      if (pending.approvalId === id) finishDecision(req);
    }
  }

  function resolveApproval(approval: Approval) {
    const old = get().approvals[approval.id];
    if (old && old.status !== "pending") return;
    if (approval.status !== "pending") finishApproval(approval.id);
    set((state) => ({ approvals: { ...state.approvals, [approval.id]: approval } }));
    replaceRow(approval.conversation_id, approval.message_id, (message) => applyApproval(message, approval));
  }

  function receiveTyping(event: TypingUpdatedPayload) {
    if (event.actor_kind === "human" && event.actor_id === get().userId) return;
    const id = event.conversation_id;
    const key = [id, event.actor_kind, event.actor_id].join(":");
    window.clearTimeout(typingTimers.get(key));
    typingTimers.delete(key);
    const others = (get().typing[id] ?? []).filter((actor) => !sameActor(actor, event));
    if (event.is_typing) {
      others.push(event);
      typingTimers.set(key, window.setTimeout(() => receiveTyping({ ...event, is_typing: false }), 4000));
    }
    set((state) => ({ typing: { ...state.typing, [id]: others } }));
  }

  async function refreshConversations(loadActive: boolean) {
    const version = ++listVersion;
    const cache = cacheVersion;
    changedDuringLoad.clear();
    set({ loading: true, listError: "" });
    try {
      const result = await api.request("listConversations");
      if (version !== listVersion) return;
      const state = get();
      const local = new Map(state.conversations.map((room) => [room.id, room]));
      // Keep live metadata and rooms restored by new messages during this request.
      const rooms: Conversation[] = [];
      for (const item of result.conversations) {
        const saved = hidden.get(item.id);
        if (saved && item.last_seq <= saved.through) continue;
        hidden.delete(item.id);
        const old = local.get(item.id) ?? saved?.room;
        rooms.push(old && changedDuringLoad.has(item.id)
          ? mergeConversation(item, old) : mergeConversation(old, item));
        local.delete(item.id);
      }
      for (const room of local.values()) {
        if (changedDuringLoad.has(room.id)) rooms.push(room);
      }
      const conversations = sortConversations(rooms, state.userId);
      const active = conversations.find((item) => item.id === state.activeId) ?? (loadActive ? conversations[0] : undefined);
      const activeId = active?.id ?? null;
      set({ conversations, activeId, highlightedMessageId: activeId === state.activeId ? state.highlightedMessageId : null });
      if (cache !== cacheVersion) return;
      cacheLater();
      if (!loadActive) return;
      if (active && !timeline(active.id).initialized) void get().loadMessages(active.id);
      else if (active && active.last_seq > latestSeq(timeline(active.id).messages)) get().sync(active.id);
    } catch (error) {
      if (version === listVersion) set({ listError: errorText(error) });
    } finally {
      if (version === listVersion) set({ loading: false });
    }
  }

  return {
    ...initialState(),
    start(userId) {
      if (get().userId && get().userId !== userId) get().reset();
      set({ userId });
      socket.connect();
      void get().loadConversations();
      void hydrateConversations(userId);
      void useSocialStore.getState().loadFriends();
      void useSocialStore.getState().loadAgents();
    },
    reset() {
      epoch++;
      listVersion++;
      jumpVersion++;
      stopCache(true);
      useSearchStore.getState().clear();
      connectedOnce = false;
      hidden.clear();
      reactions.clear();
      changedDuringLoad.clear();
      syncAfterHistory.clear();
      window.clearTimeout(agentRefresh);
      socket.disconnect();
      for (const timer of typingTimers.values()) window.clearTimeout(timer);
      typingTimers.clear();
      for (const { timer } of sends.values()) window.clearTimeout(timer);
      sends.clear();
      for (const { timer } of decisions.values()) window.clearTimeout(timer);
      decisions.clear();
      set(initialState());
    },
    clearCache(userId) {
      if (get().userId === userId) stopCache(false);
      return clearUserCache(userId);
    },
    resume() {
      const id = get().activeId;
      if (id) {
        const current = timeline(id);
        if (current.loading && !current.initialized) syncAfterHistory.add(id);
        else get().sync(id);
        void reconcile(id);
      }
      if (connectedOnce) {
        void get().loadConversations();
        void useSocialStore.getState().loadFriends();
        void useSocialStore.getState().loadAgents();
      }
      connectedOnce = true;
    },
    loadConversations: () => refreshConversations(true),
    select(id) {
      if (!get().conversations.some((item) => item.id === id)) return;
      jumpVersion++;
      set({ activeId: id, notice: "", highlightedMessageId: null });
      if (!timeline(id).initialized) void get().loadMessages(id);
      else if (get().connection === "connected") {
        get().sync(id);
        void reconcile(id);
      }
      else void get().loadMessages(id);
    },
    enter(conversation) {
      listVersion++;
      const { conversations, userId } = get();
      const old = conversations.find((item) => item.id === conversation.id) ?? hidden.get(conversation.id)?.room;
      hidden.delete(conversation.id);
      const rooms = [mergeConversation(old, conversation), ...conversations.filter((c) => c.id !== conversation.id)];
      set({ conversations: sortConversations(rooms, userId), loading: false, listError: "" });
      cacheLater();
      get().select(conversation.id);
    },
    async loadMessages(id, earlier = false) {
      const current = timeline(id);
      if (current.loading || current.earlier) return;
      const version = epoch;
      const cache = cacheVersion;
      const before = earlier ? historyCursor(current.messages) : undefined;
      if (earlier && (!before || !current.hasMore)) return;
      patch(id, { loading: !earlier, earlier, error: "" });
      if (!current.initialized && !current.messages.length && get().userId) void hydrateMessages(get().userId, id);
      try {
        const result = await api.request("listMessages", {
          path: { id }, query: { limit: pageSize, before_seq: before },
        });
        if (version !== epoch) return;
        merge(id, result.messages, {
          loading: false, earlier: false, initialized: true,
          hasMore: earlier || !current.initialized ? result.has_more : current.hasMore,
        }, cache);
        // The HTTP snapshot can lag behind an event received while it was in
        // flight. Sync from that snapshot if the live tail skips any seqs.
        const deferred = syncAfterHistory.delete(id);
        if (!earlier) {
          const snapshot = result.messages.reduce((max, row) => Math.max(max, row.seq), 0);
          const tail = historyCursor(timeline(id).messages);
          if (tail && tail > snapshot + 1) get().sync(id, snapshot);
          else if (deferred) get().sync(id);
        }
      } catch (error) {
        if (version === epoch) patch(id, { loading: false, earlier: false, error: errorText(error) });
      }
    },
    setHighlightedMessage(id) {
      set({ highlightedMessageId: id });
    },
    async jumpToMessage(id, messageId, seq) {
      const login = epoch;
      const cache = cacheVersion;
      const version = ++jumpVersion;
      const current = () => login === epoch && version === jumpVersion;
      const known = () => get().conversations.some((item) => item.id === id);
      if (!known()) {
        set({ highlightedMessageId: null });
        await refreshConversations(false);
        if (!current() || !known()) return false;
      }
      // Normal select() also fetches the latest page. A jump needs only the
      // specified window and must leave earlier-page cursors intact.
      set({ activeId: id, notice: "", highlightedMessageId: null });
      const findTarget = () => {
        const rows = timeline(id).messages;
        return rows.find((row) => row.id === messageId) ?? rows.find((row) => seq > 0 && row.seq === seq);
      };
      let target = findTarget();
      if (!target) {
        const thread = timeline(id);
        if (!thread.initialized && thread.error) patch(id, { error: "" });
        let failure = "";
        try {
          const result = await api.request("listMessages", {
            path: { id }, query: { after_seq: Math.max(0, seq - 20), limit: 50 },
          });
          if (!current() || get().activeId !== id) return false;
          merge(id, result.messages, undefined, cache);
        } catch (error) {
          failure = errorText(error);
        }
        if (!current() || get().activeId !== id) return false;
        // A live event can satisfy the jump even when the window request fails.
        target = findTarget();
        if (!target) {
          const notice = failure || "未找到目标消息";
          const latest = timeline(id);
          if (!latest.initialized && !latest.loading && !latest.messages.length) patch(id, { error: notice });
          else set({ notice });
          return false;
        }
      }
      set({ highlightedMessageId: target.id });
      return true;
    },
    sync(id, after = latestSeq(timeline(id).messages)) {
      socket.send({ type: "conversation.sync", payload: { conversation_id: id, after_seq: after, limit: 100 } });
    },
    markRead(id) {
      const { userId, conversations, activeId } = get();
      const conversation = conversations.find((c) => c.id === id);
      const seq = latestSeq(timeline(id).messages);
      if (!conversation || activeId !== id || seq <= readSeq(conversation, userId)) return;
      if (!socket.send({ type: "conversation.read", payload: { conversation_id: id, read_seq: seq } })) return;
      changeConversation(id, (item) => ({
        ...item, members: item.members?.map((m) => m.actor_kind === "human" && m.actor_id === userId
          ? { ...m, last_read_seq: seq } : m),
      }));
    },
    send(id, text) {
      if (!text.trim() || !get().userId) return;
      get().sendBlocks(id, [{ type: "markdown", id: "text", text }], text);
      get().setDraft(id, "");
    },
    sendBlocks(id, blocks, plainText) {
      const { userId, replyTo } = get();
      if (!blocks.length || !userId) return;
      const reply = replyTo[id];
      const clientId = crypto.randomUUID();
      const now = new Date().toISOString();
      const draft: ChatMessage = {
        id: clientId, conversation_id: id, seq: 0, sender_kind: "human", sender_id: userId,
        client_msg_id: clientId, status: "final", delivery: "pending",
        reply_to_message_id: reply?.id ?? null, ...(reply && { reply_preview: replyPreview(reply) }),
        blocks, plain_text: plainText ?? blockText(blocks), created_at: now, updated_at: now,
      };
      const current = timeline(id);
      set((state) => ({
        timelines: { ...state.timelines, [id]: { ...current, messages: [...current.messages, draft] } },
        replyTo: { ...replyTo, [id]: undefined },
      }));
      transmit(draft);
    },
    retry(id, clientId) {
      const old = timeline(id).messages.find((m) => m.id === clientId && m.delivery === "failed");
      if (!old) return;
      const draft = { ...old, delivery: "pending" as const, failure: undefined };
      replaceRow(id, clientId, () => draft);
      transmit(draft);
    },
    setDraft(id, text) {
      set((state) => ({ drafts: { ...state.drafts, [id]: text } }));
    },
    setReplyTo(id, message) {
      if (message && message.conversation_id !== id) return;
      set(({ replyTo }) => ({ replyTo: { ...replyTo, [id]: message ?? undefined } }));
    },
    editMessage(id, messageId, text) {
      return applyMessageChange(id, api.request("editMessage", {
        path: { id, messageId }, body: { blocks: [{ type: "markdown", id: "text", text }], plain_text: text },
      }));
    },
    recallMessage(id, messageId) {
      return applyMessageChange(id, api.request("recallMessage", { path: { id, messageId } }));
    },
    toggleReaction(id, messageId, emoji) {
      // Each result replaces the full reaction list. Serialize taps per message.
      const version = epoch;
      const toggle = () => {
        if (version !== epoch) throw new ApiError("登录状态已变更");
        const message = timeline(id).messages.find((row) => row.id === messageId);
        const active = !message?.reactions?.some((g) => g.emoji === emoji && g.user_ids.includes(get().userId));
        return applyMessageChange(id, api.request("toggleReaction", {
          path: { id, messageId }, body: { emoji, active },
        }));
      };
      const previous = reactions.get(messageId);
      const request = previous ? previous.then(toggle, toggle) : toggle();
      reactions.set(messageId, request);
      return request.finally(() => {
        if (reactions.get(messageId) === request) reactions.delete(messageId);
      });
    },
    setTyping(id, typing) {
      socket.send({ type: "typing.update", payload: { conversation_id: id, is_typing: typing } });
    },
    async decide(approvalId, decision) {
      const known = get().approvals[approvalId];
      if (get().decisions[approvalId]?.pending || (known && known.status !== "pending")) return;
      const req = crypto.randomUUID();
      setDecision(approvalId, { pending: true });
      const timer = window.setTimeout(() => finishDecision(req, "未收到审批结果，请核对后重试"), 16_000);
      decisions.set(req, { approvalId, room: get().activeId, timer });
      if (socket.send({ type: "approval.decide", req_id: req, payload: { approval_id: approvalId, decision } })) return;
      const version = epoch;
      try {
        const { approval } = await api.request("decideApproval", { path: { id: approvalId }, body: { decision } });
        if (version === epoch) resolveApproval(approval);
      } catch (error) {
        finishDecision(req, errorText(error), error instanceof ApiError ? error.detail?.code : undefined);
      }
    },
    async addMembers(id, members) {
      const version = epoch;
      const result = await api.request("addMembers", { path: { id }, body: { members } });
      if (version === epoch) changeConversation(id, (c) => ({
        ...c, members: updateMembers(c.members ?? [], result.members),
      }));
    },
    async removeMember(id, actor) {
      const version = epoch;
      await api.request("removeMember", { path: { id, actorId: actor.actor_id, actorKind: actor.actor_kind } });
      if (version === epoch) changeConversation(id, (c) => ({
        ...c, members: c.members?.filter((m) => !sameActor(m, actor)),
      }));
    },
    async changePolicy(id, agentId, policy) {
      const version = epoch;
      const { member } = await api.request("updateAgentPolicy", {
        path: { id, agentId }, body: { agent_context_policy: policy },
      });
      if (version === epoch) changeConversation(id, (c) => ({
        ...c, members: updateMembers(c.members ?? [], [member]),
      }));
    },
    async updateConversation(id, body) {
      const version = epoch;
      const { conversation } = await api.request("updateConversation", { path: { id }, body });
      if (version === epoch) applyConversation(conversation);
      return conversation;
    },
    async updateMemberRole(id, userId, role) {
      const version = epoch;
      const { member } = await api.request("updateMemberRole", { path: { id, userId }, body: { role } });
      if (version === epoch) changeConversation(id, (c) => ({
        ...c, members: updateMembers(c.members ?? [], [member]),
      }), true);
    },
    async transferOwner(id, newOwnerId) {
      const version = epoch;
      const { conversation } = await api.request("transferGroupOwner", {
        path: { id }, body: { new_owner_id: newOwnerId },
      });
      if (version === epoch) applyConversation(conversation);
      return conversation;
    },
    async leaveGroup(id) {
      const version = epoch;
      await api.request("leaveConversation", { path: { id } });
      if (version !== epoch) return;
      hidden.delete(id);
      removeConversation(id);
    },
    async disbandGroup(id) {
      const version = epoch;
      await api.request("disbandGroup", { path: { id } });
      if (version === epoch) changeConversation(id, (c) => ({
        ...c, disbanded_at: c.disbanded_at ?? new Date().toISOString(),
      }), true);
    },
    async updatePreferences(id, body) {
      const version = epoch;
      const { member } = await api.request("updateConversationPreferences", { path: { id }, body });
      if (version !== epoch) return;
      const update = (c: Conversation) => ({ ...c, members: updateMembers(c.members ?? [], [member]) });
      const room = get().conversations.find((item) => item.id === id);
      const restored = body.hide === false && restoreHidden(id);
      if (body.hide && room) {
        hidden.set(id, { room: update(room), through: room.last_seq });
        removeConversation(id);
      } else if (restored) {
        set(({ conversations, userId }) => ({
          conversations: sortConversations([...conversations, update(restored)], userId),
        }));
        cacheLater();
      } else {
        changeConversation(id, update, true);
      }
    },
    receive(frame) {
      switch (frame.type) {
        case "auth.ok": {
          const { user, online_agents } = frame.payload;
          if (user.id !== get().userId || user.status !== "active") {
            void useAuthStore.getState().logout();
            return;
          }
          useAuthStore.getState().updateUser(user);
          set({ onlineUsers: new Set([user.id]), onlineAgents: new Set(online_agents) });
          return;
        }
        case "pong": return;
        case "conversation.updated": return applyConversation(frame.payload.conversation);
        case "error": {
          const req = frame.req_id;
          const reason = detailText(frame.payload);
          if (req && sends.has(req)) sendFailed(req, reason);
          else if (req && decisions.has(req)) finishDecision(req, reason, frame.payload.code);
          else set({ notice: reason });
          return;
        }
        case "presence.updated": {
          const { actor_kind, actor_id, online } = frame.payload;
          const key = actor_kind === "agent" ? "onlineAgents" : "onlineUsers";
          const ids = new Set(get()[key]);
          if (online) ids.add(actor_id);
          else ids.delete(actor_id);
          set({ [key]: ids });
          if (actor_kind === "agent" && online) {
            // The HAP hello that advertises commands follows presence.
            window.clearTimeout(agentRefresh);
            agentRefresh = window.setTimeout(() => void useSocialStore.getState().loadAgents(), 350);
          }
          return;
        }
        case "typing.updated": return receiveTyping(frame.payload);
        case "conversation.read.updated": {
          const event = frame.payload;
          changeConversation(event.conversation_id, (item) => ({
            ...item, members: item.members?.map((m) => sameActor(m, event)
              ? { ...m, last_read_seq: Math.max(m.last_read_seq, event.read_seq) } : m),
          }));
          return;
        }
        case "approval.updated": return resolveApproval(frame.payload.approval);
        case "conversation.sync.result": {
          const { conversation_id: id, messages, has_more } = frame.payload;
          merge(id, messages);
          if (has_more && messages.length) get().sync(id, Math.max(...messages.map((m) => m.seq)));
          return;
        }
        case "message.ack": {
          const { conversation_id: id, client_msg_id, message_id, seq } = frame.payload;
          const rows = timeline(id).messages;
          const pending = rows.find((m) => m.client_msg_id === client_msg_id
            && m.sender_kind === "human" && m.sender_id === get().userId && m.delivery);
          if (pending) {
            const echo = rows.find((m) => m.id === message_id && m.sender_kind === "human"
              && m.sender_id === get().userId && !m.delivery);
            const confirmed = { ...(echo ?? pending), id: message_id, seq, client_msg_id };
            delete confirmed.delivery;
            delete confirmed.failure;
            mergeLive(confirmed);
          }
          return;
        }
        case "message.created": {
          const message = frame.payload.message;
          mergeLive(message);
          if (!(message.sender_kind === "human" && message.sender_id === get().userId) && message.status !== "recalled") {
            set({ lastIncoming: message });
          }
          return;
        }
        case "message.updated":
          return mergeLive(frame.payload.message);
        case "message.stream.start": {
          const { message_id, conversation_id, seq, sender_kind, sender_id } = frame.payload;
          if (timeline(conversation_id).messages.some((m) => m.id === message_id)) return;
          mergeLive({
            id: message_id, conversation_id, seq, sender_kind, sender_id,
            client_msg_id: null, reply_to_message_id: null, status: "streaming",
            blocks: [], plain_text: "", created_at: frame.ts, updated_at: frame.ts,
          });
          return;
        }
        case "message.stream.delta": {
          const delta = frame.payload;
          replaceRow(delta.conversation_id, delta.message_id, (m) => {
            const next = applyDelta(m, delta, frame.ts);
            return delta.op === "upsert_block" && delta.block.type === "action_card"
              ? withApprovalStatus(next, get().approvals) : next;
          });
          return;
        }
        case "message.stream.end": {
          const { conversation_id, message_id, blocks, plain_text, status } = frame.payload;
          replaceRow(conversation_id, message_id, (m) => m.status === "streaming"
            ? withApprovalStatus({ ...m, blocks, plain_text, status, updated_at: frame.ts }, get().approvals) : m);
          return;
        }
      }
    },
  };
});
