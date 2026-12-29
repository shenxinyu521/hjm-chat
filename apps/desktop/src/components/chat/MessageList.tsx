import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, Check, CheckCheck, Clock3, RotateCcw } from "lucide-react";
import type { Conversation } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { emptyTimeline, latestSeq, rowKey, type ChatMessage } from "../../stores/timeline";
import { Avatar, ErrorLine, Icon, Spinner } from "../common";
import { timeLabel, useDirectory, type Directory } from "../directory";
import { RichBlockRenderer } from "./RichBlockRenderer";

function sameGroup(previous: ChatMessage | undefined, current: ChatMessage): boolean {
  if (!previous || previous.sender_kind === "system" || current.sender_kind === "system") return false;
  if (previous.sender_kind !== current.sender_kind || previous.sender_id !== current.sender_id) return false;
  const prevTime = new Date(previous.created_at);
  const currTime = new Date(current.created_at);
  if (prevTime.toDateString() !== currTime.toDateString()) return false;
  return Math.abs(currTime.getTime() - prevTime.getTime()) <= 3 * 60 * 1000;
}

const MessageRow = memo(function MessageRow({ message, own, read, grouped, directory }: {
  message: ChatMessage; own: boolean; read: boolean; grouped: boolean; directory: Directory;
}) {
  const sender = directory.profile(message.sender_kind, message.sender_id ?? "");
  const retry = useChatStore((s) => s.retry);
  if (message.sender_kind === "system") return <div className="system-message">{message.plain_text}</div>;
  const rich = message.blocks.some((block) => block.type !== "markdown");
  return (
    <article className="message-row" data-own={own} data-grouped={grouped} data-message={message.id}>
      {!own && (grouped ? <span className="avatar-spacer" aria-hidden="true" /> : <Avatar person={sender} presence={false} />)}
      <div className="message-body">
        {!grouped && (
          <header className="message-meta">
            {!own && <strong>{sender.name}</strong>}
            {!own && sender.kind === "agent" && sender.handle && <span className="sender-handle">@{sender.handle}</span>}
            <time dateTime={message.created_at} title={new Date(message.created_at).toLocaleString("zh-CN")}>
              {timeLabel(message.created_at)}
            </time>
            {own && !message.delivery && <span className={read ? "read-tick" : ""} title={read ? "已读" : "已发送"}>
              <Icon icon={read ? CheckCheck : Check} size={13} />
            </span>}
            {message.delivery === "pending" && <span aria-label="发送中"><Icon icon={Clock3} size={12} /></span>}
          </header>
        )}
        {message.status === "recalled" ? <span className="muted">消息已撤回</span> : (
          <div className={rich ? "rich-message" : "bubble"}>
            {message.blocks.map((block) => <RichBlockRenderer key={block.id} block={block} />)}
            {!message.blocks.length && message.plain_text}
            {message.status === "streaming" && <span className="stream-cursor" aria-label="正在输出" />}
          </div>
        )}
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

export function MessageList({ conversation }: { conversation: Conversation }) {
  const id = conversation.id;
  const thread = useChatStore((s) => s.timelines[id] ?? emptyTimeline);
  const connection = useChatStore((s) => s.connection);
  const load = useChatStore((s) => s.loadMessages);
  const markRead = useChatStore((s) => s.markRead);
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const inspectorOpen = useUIStore((s) => s.inspectorOpen);
  const modalOpen = useUIStore((s) => s.modal !== null);
  const directory = useDirectory();
  const { messages, loading, earlier, error, hasMore } = thread;
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const anchor = useRef<{ row: HTMLElement; top: number } | null>(null);
  const [away, setAway] = useState(false);
  const newest = latestSeq(messages);
  const readers = conversation.members?.filter((m) => m.actor_kind === "human" && m.actor_id !== directory.me) ?? [];
  const seen = readers.length ? Math.min(...readers.map((m) => m.last_read_seq)) : 0;

  const readVisible = useCallback(() => {
    if (!pinned.current || !newest || document.hidden || modalOpen || connection !== "connected") return;
    if ((sidebarOpen && window.innerWidth <= 680) || (inspectorOpen && window.innerWidth < 860)) return;
    markRead(id);
  }, [connection, id, inspectorOpen, markRead, modalOpen, newest, sidebarOpen]);

  function toBottom() {
    const view = viewport.current;
    if (!view) return;
    view.scrollTop = view.scrollHeight;
    pinned.current = true;
    setAway(false);
    readVisible();
  }

  function onScroll() {
    const view = viewport.current;
    if (!view) return;
    pinned.current = view.scrollHeight - view.scrollTop - view.clientHeight < 80;
    setAway(!pinned.current);
    readVisible();
  }

  function loadEarlier() {
    const row = content.current?.querySelector<HTMLElement>("[data-message]");
    if (row) anchor.current = { row, top: row.offsetTop };
    void load(id, true);
  }

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    if (anchor.current && !earlier) {
      const { row, top } = anchor.current;
      if (row.isConnected) view.scrollTop += row.offsetTop - top;
      anchor.current = null;
    } else if (pinned.current && !anchor.current) {
      view.scrollTop = view.scrollHeight;
    }
  }, [messages, earlier, loading]);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || !content.current || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => {
      if (pinned.current && !anchor.current) view.scrollTop = view.scrollHeight;
    });
    resize.observe(view);
    resize.observe(content.current);
    return () => resize.disconnect();
  }, []);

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
      <div ref={viewport} className="message-viewport" role="region" aria-label="消息记录" onScroll={onScroll}>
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
          {messages.map((message, index) => {
            const previous = messages[index - 1];
            const own = message.sender_kind === "human" && message.sender_id === directory.me;
            const grouped = sameGroup(previous, message);
            return (
              <div key={rowKey(message)} className="message-item" data-grouped={grouped}>
                <DateDivider current={message.created_at} previous={previous?.created_at} />
                <MessageRow message={message} own={own} grouped={grouped} read={own && !!message.seq && seen >= message.seq} directory={directory} />
              </div>
            );
          })}
        </div>
      </div>
      {away && <button className="jump" onClick={toBottom}><Icon icon={ArrowDown} size={14} />回到底部</button>}
    </div>
  );
}
