import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent,
} from "react";
import {
  ArrowDown, Check, CheckCheck, Clock3, Copy, Megaphone, Pencil, Reply, RotateCcw,
  SmilePlus, Undo2, X,
} from "lucide-react";
import type { Conversation, ReplyPreview } from "@hjm/protocol";
import { useVirtualList } from "../../lib/useVirtualList";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { emptyTimeline, latestSeq, rowKey, type ChatMessage } from "../../stores/timeline";
import { Avatar, ErrorLine, Icon, IconButton, Spinner, useAction } from "../common";
import { canAdmin, timeLabel, useDirectory, type Directory } from "../directory";
import { RichBlockRenderer } from "./RichBlockRenderer";

const quickEmojis = ["👍", "❤️", "😂", "🎉", "👀", "🙏"] as const;
const recallWindowMs = 2 * 60 * 1000;
const estimatedRowHeight = 78;

function sameGroup(previous: ChatMessage | undefined, current: ChatMessage): boolean {
  if (!previous || previous.sender_kind === "system" || current.sender_kind === "system") return false;
  if (previous.status === "recalled" || current.status === "recalled") return false;
  if (previous.sender_kind !== current.sender_kind || previous.sender_id !== current.sender_id) return false;
  const prevTime = new Date(previous.created_at);
  const currTime = new Date(current.created_at);
  if (prevTime.toDateString() !== currTime.toDateString()) return false;
  return Math.abs(currTime.getTime() - prevTime.getTime()) <= 3 * 60 * 1000;
}

function ReplyQuote({ preview, directory, onJump }: {
  preview: ReplyPreview; directory: Directory; onJump(id: string, seq?: number): void;
}) {
  const sender = directory.profile(preview.sender_kind, preview.sender_id ?? "");
  const text = preview.status === "recalled" ? "原消息已撤回" : (preview.plain_text || "富媒体消息");
  return (
    <button type="button" className="reply-quote" onClick={() => onJump(preview.id, preview.seq)}>
      <span className="reply-quote-author">{sender.name}</span>
      <span className="reply-quote-text truncate">{text}</span>
    </button>
  );
}

const MessageRow = memo(function MessageRow({
  message, own, read, grouped, canModerate, disbanded, highlighted, directory, onJump,
}: {
  message: ChatMessage;
  own: boolean;
  read: boolean;
  grouped: boolean;
  canModerate: boolean;
  disbanded: boolean;
  highlighted: boolean;
  directory: Directory;
  onJump(id: string, seq?: number): void;
}) {
  const sender = directory.profile(message.sender_kind, message.sender_id ?? "");
  const retry = useChatStore((s) => s.retry);
  const setReplyTo = useChatStore((s) => s.setReplyTo);
  const editMessage = useChatStore((s) => s.editMessage);
  const recallMessage = useChatStore((s) => s.recallMessage);
  const toggleReaction = useChatStore((s) => s.toggleReaction);

  const [pickingEmoji, setPickingEmoji] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [hoveredAt, setHoveredAt] = useState(0);
  const editAction = useAction();
  const rowAction = useAction();

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (message.sender_kind === "system") return <div className="system-message" data-message={message.id}>{message.plain_text}</div>;
  if (message.status === "recalled") {
    return (
      <div className="recalled-row" data-message={message.id}>
        <span>{own ? "你撤回了一条消息" : `${sender.name} 撤回了一条消息`}</span>
      </div>
    );
  }

  const rich = message.blocks.some((block) => block.type !== "markdown");
  const interactive = message.status === "final" && !message.delivery;
  const canEdit = interactive && own && !disbanded && message.blocks.length > 0
    && message.blocks.every((block) => block.type === "markdown");
  const createdMs = Date.parse(message.created_at);
  const withinWindow = hoveredAt > 0 ? hoveredAt - createdMs <= recallWindowMs : true;
  const canRecall = interactive && !disbanded && (canModerate || (own && withinWindow));
  const reactions = message.reactions ?? [];

  function startEdit() {
    setPickingEmoji(false);
    editAction.clear();
    setDraft(message.plain_text);
    setEditing(true);
  }

  function submitEdit() {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (trimmed === message.plain_text) {
      setEditing(false);
      return;
    }
    void editAction.run(async () => {
      await editMessage(message.conversation_id, message.id, trimmed);
      setEditing(false);
    });
  }

  function onEditKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setEditing(false);
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitEdit();
    }
  }

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message.plain_text);
      setCopied(true);
    } catch {
      // Ignore denied clipboard access.
    }
  }

  function react(emoji: string) {
    setPickingEmoji(false);
    void rowAction.run(() => toggleReaction(message.conversation_id, message.id, emoji));
  }

  return (
    <article className="message-row" data-own={own} data-grouped={grouped} data-message={message.id}
      data-highlight={highlighted} data-picking={pickingEmoji}
      onMouseEnter={() => setHoveredAt(Date.now())}
      onMouseLeave={() => setPickingEmoji(false)}>
      {!own && (grouped ? <span className="avatar-spacer" aria-hidden="true" /> : <Avatar person={sender} presence={false} />)}
      <div className="message-body">
        {!grouped && (
          <header className="message-meta">
            {!own && <strong>{sender.name}</strong>}
            {!own && sender.kind === "agent" && sender.handle && <span className="sender-handle">@{sender.handle}</span>}
            <time dateTime={message.created_at} title={new Date(message.created_at).toLocaleString("zh-CN")}>
              {timeLabel(message.created_at)}
            </time>
            {message.edited_at && <span className="edited-tag">已编辑</span>}
            {own && !message.delivery && <span className={read ? "read-tick" : ""} title={read ? "已读" : "已发送"}>
              <Icon icon={read ? CheckCheck : Check} size={13} />
            </span>}
            {message.delivery === "pending" && <span aria-label="发送中"><Icon icon={Clock3} size={12} /></span>}
          </header>
        )}

        <div className="message-content-wrap">
          {interactive && !editing && (
            <div className="message-actions" role="toolbar" aria-label="消息操作">
              {!disbanded && (
                <IconButton icon={SmilePlus} size={14} label="添加表情回应"
                  aria-expanded={pickingEmoji} onClick={() => setPickingEmoji((open) => !open)} />
              )}
              {!disbanded && (
                <IconButton icon={Reply} size={14} label="引用回复"
                  onClick={() => setReplyTo(message.conversation_id, message)} />
              )}
              {!!message.plain_text && (
                <IconButton icon={copied ? Check : Copy} size={14} label={copied ? "已复制" : "复制"} onClick={copyMessage} />
              )}
              {canEdit && <IconButton icon={Pencil} size={14} label="编辑消息" onClick={startEdit} />}
              {canRecall && (
                <IconButton icon={Undo2} size={14} label="撤回消息" className="danger"
                  disabled={rowAction.busy}
                  onClick={() => rowAction.run(() => recallMessage(message.conversation_id, message.id))} />
              )}
              {pickingEmoji && (
                <div className="emoji-popover" role="group" aria-label="快捷表情">
                  {quickEmojis.map((emoji) => (
                    <button key={emoji} type="button" className="emoji-pick" onClick={() => react(emoji)}>{emoji}</button>
                  ))}
                </div>
              )}
            </div>
          )}

          {editing ? (
            <div className="inline-edit">
              <textarea value={draft} aria-label="编辑消息内容" rows={2} autoFocus
                onChange={(e) => setDraft(e.target.value)} onKeyDown={onEditKeyDown} />
              <ErrorLine>{editAction.error}</ErrorLine>
              <div className="inline-edit-bar">
                <span className="muted meta">Enter 保存 · Esc 取消</span>
                <div className="actions">
                  <button type="button" className="button small" disabled={editAction.busy}
                    onClick={() => setEditing(false)}>取消</button>
                  <button type="button" className="button small primary" disabled={editAction.busy || !draft.trim()}
                    onClick={submitEdit}>{editAction.busy ? "保存中…" : "保存"}</button>
                </div>
              </div>
            </div>
          ) : (
            <div className={rich ? "rich-message" : "bubble"}>
              {message.reply_preview && (
                <ReplyQuote preview={message.reply_preview} directory={directory} onJump={onJump} />
              )}
              {message.blocks.map((block) => <RichBlockRenderer key={block.id} block={block} />)}
              {!message.blocks.length && message.plain_text}
              {message.status === "streaming" && <span className="stream-cursor" aria-label="正在输出" />}
              {grouped && message.edited_at && <span className="edited-inline">已编辑</span>}
            </div>
          )}
        </div>

        {!!reactions.length && (
          <div className="reaction-bar" role="group" aria-label="表情回应">
            {reactions.map((group) => {
              const active = group.user_ids.includes(directory.me);
              return (
                <button key={group.emoji} type="button" className="reaction-pill" aria-pressed={active}
                  disabled={disbanded || rowAction.busy}
                  onClick={() => react(group.emoji)}>
                  <span>{group.emoji}</span>
                  <span className="reaction-count">{group.count}</span>
                </button>
              );
            })}
          </div>
        )}

        <ErrorLine>{rowAction.error}</ErrorLine>
        {message.status === "failed" && <span className="danger meta">输出中断</span>}
        {message.delivery === "failed" && (
          <div className="send-error">
            <span>{message.failure || "发送失败"}</span>
            <button type="button" onClick={() => retry(message.conversation_id, message.id)}>
              <Icon icon={RotateCcw} size={13} />重试
            </button>
          </div>
        )}
      </div>
    </article>
  );
});

const formatDay = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const formatWeekday = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });
const DateDivider = memo(function DateDivider({ current, previous }: { current: string; previous?: string }) {
  const day = new Date(current);
  if (previous && new Date(previous).toDateString() === day.toDateString()) return null;
  return <div className="date-divider">{formatDay.format(day)} · {formatWeekday.format(day)}</div>;
});

function AnnouncementBanner({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || !text.trim()) return null;
  return (
    <div className="announcement-banner" data-expanded={expanded}>
      <button type="button" className="announcement-body" onClick={() => setExpanded((v) => !v)}>
        <Icon icon={Megaphone} size={14} />
        <span className="announcement-tag">群公告</span>
        <span className={expanded ? "announcement-full" : "truncate"}>{text}</span>
      </button>
      <IconButton icon={X} size={14} label="收起群公告" onClick={() => setDismissed(true)} />
    </div>
  );
}

const VirtualMessageItem = memo(function VirtualMessageItem({
  itemKey, start, index, message, previous, own, grouped, canModerate, disbanded,
  highlighted, read, directory, onJump, onMeasure,
}: {
  itemKey: string;
  start: number;
  index: number;
  message: ChatMessage;
  previous?: ChatMessage;
  own: boolean;
  grouped: boolean;
  canModerate: boolean;
  disbanded: boolean;
  highlighted: boolean;
  read: boolean;
  directory: Directory;
  onJump(id: string, seq?: number): void;
  onMeasure(key: string, height: number): void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = rowRef.current;
    if (!node) return;
    const report = () => {
      const height = node.getBoundingClientRect().height || node.offsetHeight;
      if (height > 0) onMeasure(itemKey, height);
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [itemKey, onMeasure]);

  return (
    <div
      ref={rowRef}
      className="message-item virtual-row"
      data-first={index === 0}
      data-grouped={grouped}
      style={{ transform: `translateY(${start}px)` }}
    >
      <DateDivider current={message.created_at} previous={previous?.created_at} />
      <MessageRow
        message={message}
        own={own}
        grouped={grouped}
        canModerate={canModerate}
        disbanded={disbanded}
        highlighted={highlighted}
        read={read}
        directory={directory}
        onJump={onJump}
      />
    </div>
  );
});

export function MessageList({ conversation }: { conversation: Conversation }) {
  const id = conversation.id;
  const thread = useChatStore((s) => s.timelines[id] ?? emptyTimeline);
  const connection = useChatStore((s) => s.connection);
  const storeHighlight = useChatStore((s) => s.highlightedMessageId);
  const setStoreHighlight = useChatStore((s) => s.setHighlightedMessage);
  const jumpToHistoryMessage = useChatStore((s) => s.jumpToMessage);
  const load = useChatStore((s) => s.loadMessages);
  const markRead = useChatStore((s) => s.markRead);
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const inspectorOpen = useUIStore((s) => s.inspectorOpen);
  const modalOpen = useUIStore((s) => s.modal !== null);
  const directory = useDirectory();
  const { messages, loading, earlier, error, hasMore } = thread;

  const viewport = useRef<HTMLDivElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const pinned = useRef(!storeHighlight);
  const jumping = useRef(false);
  const anchor = useRef<{ key: string; offset: number } | null>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  const [away, setAway] = useState(false);
  const [localHighlight, setLocalHighlight] = useState("");

  const setViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewport.current = node;
    setScrollElement(node);
  }, []);

  const keys = useMemo(() => messages.map((message) => rowKey(message)), [messages]);
  const { items: virtualItems, totalSize: virtualTotalSize, offsetForIndex, measure } = useVirtualList({
    keys, estimateSize: estimatedRowHeight, overscan: 10, scrollElement,
  });
  const offsetForIndexRef = useRef(offsetForIndex);
  useLayoutEffect(() => {
    offsetForIndexRef.current = offsetForIndex;
  }, [offsetForIndex]);

  const newest = latestSeq(messages);
  const behindTail = messages.length > 0 && newest > 0 && newest < conversation.last_seq;
  const activeHighlight = storeHighlight || localHighlight;
  const readers = conversation.members?.filter((m) => m.actor_kind === "human" && m.actor_id !== directory.me) ?? [];
  const seen = readers.length ? Math.min(...readers.map((m) => m.last_read_seq)) : 0;
  const myRole = conversation.members?.find((m) => m.actor_kind === "human" && m.actor_id === directory.me)?.role ?? "";
  const canModerate = conversation.kind === "group" && canAdmin(myRole);
  const disbanded = Boolean(conversation.disbanded_at);

  const handleMeasure = useCallback((key: string, height: number) => {
    const delta = measure(key, height);
    if (delta !== 0 && !pinned.current && !jumping.current && viewport.current) {
      viewport.current.scrollTop += delta;
    }
  }, [measure]);

  const scrollToMessageIndex = useCallback((targetIndex: number, targetId: string) => {
    const view = viewport.current;
    if (!view || targetIndex < 0) return;
    pinned.current = false;
    jumping.current = true;
    const trackTop = track.current?.offsetTop ?? 0;
    const rowStart = offsetForIndexRef.current(targetIndex);
    const targetTop = Math.max(0, trackTop + rowStart - Math.max(72, view.clientHeight * 0.32));
    view.scrollTop = targetTop;
    view.dispatchEvent(new Event("scroll"));
    setAway(view.scrollHeight - view.scrollTop - view.clientHeight >= 80 || behindTail);
    const refine = () => {
      const node = content.current?.querySelector<HTMLElement>(`[data-message="${targetId}"]`);
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      jumping.current = false;
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(refine);
    else refine();
  }, [behindTail]);

  const jumpToMessage = useCallback((targetId: string, targetSeq?: number) => {
    const targetIndex = messages.findIndex((message) => message.id === targetId);
    if (targetIndex >= 0) {
      setLocalHighlight(targetId);
      scrollToMessageIndex(targetIndex, targetId);
      window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setLocalHighlight(""), 1800);
      return;
    }
    if (targetSeq && targetSeq > 0) {
      void jumpToHistoryMessage(id, targetId, targetSeq);
    }
  }, [id, jumpToHistoryMessage, messages, scrollToMessageIndex]);

  useLayoutEffect(() => {
    if (!storeHighlight) return;
    const targetIndex = messages.findIndex((message) => message.id === storeHighlight);
    if (targetIndex < 0) return;
    scrollToMessageIndex(targetIndex, storeHighlight);
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => {
      setStoreHighlight(null);
    }, 1800);
  }, [messages, scrollToMessageIndex, setStoreHighlight, storeHighlight]);

  useEffect(() => () => window.clearTimeout(highlightTimer.current), []);

  const readVisible = useCallback(() => {
    if (!pinned.current || !newest || document.hidden || modalOpen || connection !== "connected") return;
    if ((sidebarOpen && window.innerWidth <= 680) || (inspectorOpen && window.innerWidth < 860)) return;
    markRead(id);
  }, [connection, id, inspectorOpen, markRead, modalOpen, newest, sidebarOpen]);

  function toBottom() {
    const view = viewport.current;
    if (!view) return;
    pinned.current = true;
    jumping.current = false;
    setAway(false);
    if (behindTail || !thread.initialized) {
      void load(id, false);
      return;
    }
    view.scrollTop = view.scrollHeight;
    view.dispatchEvent(new Event("scroll"));
    readVisible();
  }

  function onScroll() {
    const view = viewport.current;
    if (!view) return;
    if (jumping.current) return;
    pinned.current = !behindTail && view.scrollHeight - view.scrollTop - view.clientHeight < 80;
    setAway(!pinned.current);
    readVisible();
  }

  function loadEarlier() {
    const firstItem = virtualItems[0];
    if (firstItem) {
      anchor.current = { key: firstItem.key, offset: firstItem.start };
    } else if (messages[0]) {
      anchor.current = { key: rowKey(messages[0]), offset: 0 };
    }
    void load(id, true);
  }

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    if (anchor.current && !earlier) {
      const { key, offset } = anchor.current;
      const nextIndex = messages.findIndex((message) => rowKey(message) === key);
      if (nextIndex >= 0) {
        const delta = offsetForIndexRef.current(nextIndex) - offset;
        if (delta > 0) {
          view.scrollTop += delta;
          view.dispatchEvent(new Event("scroll"));
        }
      }
      anchor.current = null;
    } else if (pinned.current && !anchor.current && !jumping.current && !storeHighlight) {
      view.scrollTop = view.scrollHeight;
    }
  }, [messages, virtualTotalSize, earlier, loading, storeHighlight]);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || !content.current || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => {
      if (pinned.current && !anchor.current && !jumping.current && !storeHighlight) {
        view.scrollTop = view.scrollHeight;
      }
    });
    resize.observe(view);
    resize.observe(content.current);
    return () => resize.disconnect();
  }, [storeHighlight]);

  useEffect(() => {
    readVisible();
    document.addEventListener("visibilitychange", readVisible);
    window.addEventListener("resize", readVisible);
    return () => {
      document.removeEventListener("visibilitychange", readVisible);
      window.removeEventListener("resize", readVisible);
    };
  }, [readVisible]);

  return (
    <div className="message-stage">
      {conversation.kind === "group" && conversation.announcement && (
        <AnnouncementBanner key={conversation.announcement} text={conversation.announcement} />
      )}
      <div className="message-scroll-shell">
        <div ref={setViewportRef} className="message-viewport" role="region" aria-label="消息记录" onScroll={onScroll}>
          <div ref={content} className="messages">
            {hasMore && !error && (
              <button className="load-more" disabled={earlier} onClick={loadEarlier}>
                {earlier ? <Spinner label="正在加载…" /> : "加载更早消息"}
              </button>
            )}
            <ErrorLine retry={() => thread.initialized && hasMore ? loadEarlier() : void load(id)}>{error}</ErrorLine>
            {!messages.length && !error && (
              <div className="empty-state">
                {loading || !thread.initialized ? <Spinner label="正在加载消息…" /> : <>
                  <h2>还没有消息</h2>
                  <p>发送第一条消息，开始对话。</p>
                </>}
              </div>
            )}
            {messages.length > 0 && (
              <div ref={track} className="message-virtual-track" style={{ height: virtualTotalSize }}>
                {virtualItems.map((item) => {
                  const message = messages[item.index]!;
                  const previous = messages[item.index - 1];
                  const own = message.sender_kind === "human" && message.sender_id === directory.me;
                  const grouped = sameGroup(previous, message);
                  return (
                    <VirtualMessageItem
                      key={item.key}
                      itemKey={item.key}
                      start={item.start}
                      index={item.index}
                      message={message}
                      previous={previous}
                      own={own}
                      grouped={grouped}
                      canModerate={canModerate}
                      disbanded={disbanded}
                      highlighted={activeHighlight === message.id}
                      read={own && !!message.seq && seen >= message.seq}
                      directory={directory}
                      onJump={jumpToMessage}
                      onMeasure={handleMeasure}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>
        {(away || behindTail) && (
          <button className="jump" onClick={toBottom}>
            <Icon icon={ArrowDown} size={14} />
            {behindTail ? "回到最新消息" : "回到底部"}
          </button>
        )}
      </div>
    </div>
  );
}
