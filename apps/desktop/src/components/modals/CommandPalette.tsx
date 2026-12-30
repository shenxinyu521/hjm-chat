import { useEffect, useState } from "react";
import {
  Check, CornerDownLeft, Cpu, MessageSquareText, Search, Settings2, ShieldCheck,
  UsersRound, UserRoundPlus, type LucideIcon,
} from "lucide-react";
import type { MessageSearchHit, User } from "@hjm/protocol";
import { useAppearanceStore } from "../../lib/appearance";
import { useChatStore } from "../../stores/chatStore";
import { highlightSegments, useSearchStore } from "../../stores/searchStore";
import { useUIStore } from "../../stores/uiStore";
import { modes } from "../AppearancePicker";
import { Avatar, Icon, Spinner } from "../common";
import { canAdmin, timeLabel, useDirectory, type Profile } from "../directory";
import { Modal } from "./Modal";

interface CommandOption {
  id: string;
  section: string;
  kind: "command" | "message";
  title: string;
  subtitle?: string;
  timestamp?: string;
  keywords?: string;
  person?: Profile;
  icon?: LucideIcon;
  checked?: boolean;
  hit?: MessageSearchHit;
  run(): void;
}

function visualWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e7f ? 2 : 1;
}

function searchExcerpt(text: string, query: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const needle = query.trim().toLowerCase();
  if (!needle) return normalized;
  const idx = normalized.toLowerCase().indexOf(needle);
  if (idx <= 0) return normalized;
  let prefixCols = 0;
  for (const ch of normalized.slice(0, idx)) prefixCols += visualWidth(ch);
  if (prefixCols <= 20) return normalized;
  let start = idx;
  let kept = 0;
  const chars = Array.from(normalized.slice(0, idx));
  for (let i = chars.length - 1; i >= 0; i--) {
    const w = visualWidth(chars[i]!);
    if (kept + w > 16) break;
    kept += w;
    start -= chars[i]!.length;
  }
  return (start > 0 ? "…" : "") + normalized.slice(start);
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = highlightSegments(text, query);
  return (
    <>
      {segments.map((part, i) => part.match
        ? <mark key={i} className="search-mark">{part.text}</mark>
        : <span key={i}>{part.text}</span>)}
    </>
  );
}

export function CommandPalette({ user }: { user: User }) {
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"all" | "current">("all");
  const [index, setIndex] = useState(0);
  const directory = useDirectory();
  const conversations = useChatStore((s) => s.conversations);
  const activeId = useChatStore((s) => s.activeId);
  const select = useChatStore((s) => s.select);
  const jumpToMessage = useChatStore((s) => s.jumpToMessage);
  const open = useUIStore((s) => s.open);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  const theme = useAppearanceStore();

  const searchHits = useSearchStore((s) => s.hits);
  const searchTotal = useSearchStore((s) => s.total);
  const searchHasMore = useSearchStore((s) => s.hasMore);
  const searchLoading = useSearchStore((s) => s.loading);
  const searchLoadingMore = useSearchStore((s) => s.loadingMore);
  const searchError = useSearchStore((s) => s.error);
  const searchQuery = useSearchStore((s) => s.query);
  const runSearch = useSearchStore((s) => s.search);
  const loadMoreHits = useSearchStore((s) => s.loadMore);
  const clearSearch = useSearchStore((s) => s.clear);

  const visibleConversations = conversations.filter((room) => agentsEnabled || room.kind !== "agent_dm");
  const roomById = new Map(conversations.map((room) => [room.id, room]));
  const activeRoom = activeId ? visibleConversations.find((room) => room.id === activeId) : undefined;
  const effectiveScope = activeRoom ? scope : "all";
  const scopeConversationId = effectiveScope === "current" ? activeRoom?.id ?? null : null;
  const trimmed = search.trim();

  useEffect(() => () => {
    clearSearch();
  }, [clearSearch]);

  useEffect(() => {
    if (!trimmed) {
      clearSearch();
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(trimmed, scopeConversationId);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [trimmed, scopeConversationId, runSearch, clearSearch]);

  const localCommands: CommandOption[] = visibleConversations.map((room) => {
    const person = directory.room(room);
    return {
      id: "room:" + room.id,
      kind: "command",
      title: person.name,
      section: "会话",
      person,
      keywords: [person.handle, person.chatNo, person.groupNo, person.realName].filter(Boolean).join(" "),
      run() {
        select(room.id);
        useUIStore.getState().focusChat();
        open(null);
      },
    };
  });
  localCommands.push(
    { id: "friends", kind: "command", title: "好友", icon: UserRoundPlus, section: "快捷操作", run: () => open("friends") },
    { id: "group", kind: "command", title: "创建群聊", icon: UsersRound, section: "快捷操作", run: () => open("group") },
  );
  if (agentsEnabled) {
    localCommands.push({ id: "agents", kind: "command", title: "Agent 中心", icon: Cpu, section: "快捷操作", run: () => open("agents") });
  }
  localCommands.push({ id: "settings", kind: "command", title: "设置", icon: Settings2, section: "快捷操作", run: () => open("settings") });
  if (canAdmin(user.role)) {
    localCommands.push({ id: "admin", kind: "command", title: "治理后台", section: "快捷操作", icon: ShieldCheck, run: () => open("admin") });
  }
  for (const { name, icon, label, value } of modes) {
    localCommands.push({
      id: "theme:" + value,
      kind: "command",
      title: label + " · " + name,
      icon,
      section: "切换主题",
      checked: theme.preference === value,
      run() {
        theme.select(value);
        open(null);
      },
    });
  }

  const needle = trimmed.toLowerCase();
  const matchedLocal = needle
    ? localCommands.filter((item) => [item.title, item.section, item.keywords].join(" ").toLowerCase().includes(needle))
    : localCommands;

  const visibleHits = trimmed
    ? searchHits.filter((hit) => {
      const room = roomById.get(hit.conversation_id);
      return agentsEnabled || room?.kind !== "agent_dm";
    })
    : [];

  const messageOptions: CommandOption[] = visibleHits.map((hit) => {
    const room = roomById.get(hit.conversation_id);
    const roomProfile = room ? directory.room(room) : undefined;
    const sender = directory.profile(hit.sender_kind, hit.sender_id ?? "");
    const title = roomProfile?.name || sender.name;
    const showSender = room?.kind === "group" || (roomProfile && sender.name !== roomProfile.name);
    return {
      id: "msg:" + hit.message_id,
      kind: "message",
      section: "消息记录",
      title,
      subtitle: showSender ? sender.name : undefined,
      timestamp: timeLabel(hit.created_at),
      person: roomProfile ?? sender,
      hit,
      run() {
        useUIStore.getState().focusChat();
        open(null);
        void jumpToMessage(hit.conversation_id, hit.message_id, hit.seq);
      },
    };
  });

  const results: CommandOption[] = messageOptions.length
    ? [
      ...matchedLocal.filter((item) => item.section === "会话"),
      ...messageOptions,
      ...matchedLocal.filter((item) => item.section !== "会话"),
    ]
    : matchedLocal;

  const active = index < results.length ? index : 0;
  const activeRoomName = activeRoom ? directory.room(activeRoom).name : "";
  const activeHighlightQuery = searchQuery || trimmed;

  useEffect(() => {
    document.getElementById("command-" + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, search, results.length]);

  const showSearchFeedback = trimmed.length > 0 && (searchLoading || Boolean(searchError) || (searchQuery === trimmed && visibleHits.length === 0));

  return (
    <Modal title="命令面板" variant="palette">
      <div className="command-search">
        <Icon icon={Search} size={19} />
        <input
          data-initial-focus
          role="combobox"
          aria-expanded="true"
          aria-controls="command-results"
          aria-activedescendant={results.length ? "command-" + active : undefined}
          aria-label="搜索会话与命令"
          placeholder="搜索会话、消息记录、HJM 号与命令…"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !results.length) return;
            if (event.key === "Enter") {
              event.preventDefault();
              results[active]?.run();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((active + (event.key === "ArrowUp" ? -1 : 1) + results.length) % results.length);
            }
          }}
        />
        <button type="button" onClick={() => open(null)} aria-label="关闭"><kbd>Esc</kbd></button>
      </div>

      {trimmed.length > 0 && (
        <div className="command-scope-bar">
          {activeRoom ? (
            <div className="command-scope-tabs" role="tablist" aria-label="消息检索范围">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveScope === "all"}
                onClick={() => { setScope("all"); setIndex(0); }}
              >
                全部会话
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveScope === "current"}
                onClick={() => { setScope("current"); setIndex(0); }}
              >
                <span className="truncate">当前 · {activeRoomName}</span>
              </button>
            </div>
          ) : (
            <span className="command-scope-label">
              <Icon icon={MessageSquareText} size={13} />
              全局消息检索
            </span>
          )}
          <span className="command-search-meta" aria-live="polite">
            {searchLoading
              ? "检索中…"
              : searchTotal > 0
                ? `命中 ${searchTotal} 条消息`
                : searchQuery === trimmed && !searchError
                  ? "无消息命中"
                  : ""}
          </span>
        </div>
      )}

      <div role="listbox" id="command-results" className="modal-scroll">
        {!results.length && !searchLoading && !searchError && (
          <div className="quiet-state">没有匹配的会话、消息或命令</div>
        )}
        {results.map((item, i) => {
          const isFirstOfSection = item.section !== results[i - 1]?.section;
          const isLastMessageHit = item.kind === "message" && results[i + 1]?.kind !== "message";
          return (
            <div key={item.id} role="presentation">
              {isFirstOfSection && (
                <h3 className="section-label">
                  {item.section}
                  {item.section === "消息记录" && searchTotal > 0 && (
                    <span className="section-count">{visibleHits.length}/{searchTotal}</span>
                  )}
                </h3>
              )}
              {item.kind === "message" && item.hit ? (
                <button
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={"command-" + i}
                  className="command-hit"
                  aria-selected={active === i}
                  onMouseMove={() => setIndex(i)}
                  onClick={item.run}
                >
                  {item.person && <Avatar person={item.person} size="small" presence={false} />}
                  <span className="command-hit-body">
                    <span className="command-hit-head">
                      <strong className="truncate">{item.title}</strong>
                      {item.subtitle && <span className="command-hit-sender truncate">{item.subtitle}</span>}
                      {item.timestamp && <time dateTime={item.hit.created_at}>{item.timestamp}</time>}
                    </span>
                    <span className="command-hit-snippet truncate">
                      <HighlightedText text={searchExcerpt(item.hit.plain_text, activeHighlightQuery)} query={activeHighlightQuery} />
                    </span>
                  </span>
                  {active === i && <Icon icon={CornerDownLeft} size={14} />}
                </button>
              ) : (
                <button
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={"command-" + i}
                  aria-selected={active === i}
                  onMouseMove={() => setIndex(i)}
                  onClick={item.run}
                >
                  {item.person && <Avatar person={item.person} size="small" />}
                  {item.icon && <Icon icon={item.icon} />}
                  <span className="truncate">{item.title}</span>
                  {item.checked && <Icon icon={Check} size={14} />}
                  {active === i && <Icon icon={CornerDownLeft} size={14} />}
                </button>
              )}
              {isLastMessageHit && searchHasMore && (
                <div className="command-search-more">
                  <button
                    type="button"
                    className="link"
                    disabled={searchLoadingMore}
                    onClick={() => void loadMoreHits()}
                  >
                    {searchLoadingMore ? <Spinner label="正在加载更多…" /> : `加载更多消息（已显示 ${visibleHits.length} / ${searchTotal} 条）`}
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {showSearchFeedback && (
          <div className="command-search-status" role="status">
            {searchLoading && !visibleHits.length && <Spinner label="正在检索历史消息…" />}
            {searchError && (
              <div className="command-search-error">
                <span>消息检索失败：{searchError}</span>
                <button type="button" className="link" onClick={() => void runSearch(trimmed, scopeConversationId)}>
                  重试
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
