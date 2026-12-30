import { memo, useEffect, useState, type MouseEvent } from "react";
import {
  ArrowUpCircle, Bell, BellOff, Command, Cpu, EyeOff, MoreHorizontal, PanelLeftClose, Pin, PinOff,
  Search, Settings, ShieldCheck, SquarePen, UsersRound, X,
} from "lucide-react";
import type { Conversation, User } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { useSocialStore } from "../../stores/socialStore";
import { isMuted, isPinned, unread } from "../../stores/timeline";
import { useUIStore } from "../../stores/uiStore";
import { useUpdateStore } from "../../stores/updateStore";
import { Avatar, BrandMark, ErrorLine, Icon, IconButton, Spinner } from "../common";
import { canAdmin, timeLabel, useDirectory, type Directory } from "../directory";

type Filter = "all" | "dm" | "group" | "people" | "agents";

function previewText(text: string) {
  return text.slice(0, 240)
    .replace(/```[^\n]*\n?/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}

const RoomItem = memo(function RoomItem({
  room, directory, menuOpen, onToggleMenu, onCloseMenu,
}: {
  room: Conversation;
  directory: Directory;
  menuOpen: boolean;
  onToggleMenu(id: string): void;
  onCloseMenu(): void;
}) {
  const person = directory.room(room);
  const active = useChatStore((s) => s.activeId === room.id);
  const last = useChatStore((s) => s.timelines[room.id]?.messages.at(-1));
  const draft = useChatStore((s) => s.drafts[room.id]);
  const typing = useChatStore((s) => s.typing[room.id]?.length);
  const select = useChatStore((s) => s.select);
  const updatePreferences = useChatStore((s) => s.updatePreferences);
  const count = unread(room, directory.me);
  const pinned = isPinned(room, directory.me);
  const muted = isMuted(room, directory.me);
  const fallback = room.kind === "group"
    ? (room.members?.length ?? 0) + " 位成员"
    : person.kind === "agent" && person.handle ? "@" + person.handle
      : person.chatNo ? "HJM 号 " + person.chatNo : "单聊";
  const preview = last && (last.delivery || last.seq === room.last_seq)
    ? last.status === "recalled" ? "消息已撤回" : previewText(last.plain_text) || (last.status === "streaming" ? "正在输出…" : "富媒体消息")
    : fallback;

  function openContext(event: MouseEvent) {
    event.preventDefault();
    onToggleMenu(room.id);
  }

  function runPref(body: { is_pinned?: boolean; is_muted?: boolean; hide?: boolean }) {
    onCloseMenu();
    void updatePreferences(room.id, body).catch(() => {});
  }

  return (
    <div className="room-item-wrap" data-pinned={pinned} data-menu-open={menuOpen}>
      <button className="room-item" aria-current={active ? "page" : undefined} onContextMenu={openContext} onClick={() => {
        onCloseMenu();
        select(room.id);
        useUIStore.getState().focusChat();
      }}>
        <Avatar person={person} />
        <span className="room-lines">
          <span className="room-line">
            <strong className="truncate">
              {pinned && <Icon icon={Pin} size={11} className="pin-glyph" />}
              {person.name}
            </strong>
            {room.last_message_at && <time dateTime={room.last_message_at}>{timeLabel(room.last_message_at)}</time>}
          </span>
          <span className="room-line">
            <span className="truncate">
              {typing ? <span className="typing-label">正在输入…</span>
                : !active && draft ? <><span className="warning">草稿 </span>{draft}</>
                  : preview}
            </span>
            <span className="room-indicators">
              {muted && <Icon icon={BellOff} size={12} className="mute-glyph" />}
              {count > 0 && (muted
                ? <span className="unread-dot" aria-label={count + " 条未读（已免打扰）"} />
                : <span className="unread" aria-label={count + " 条未读"}>{count > 99 ? "99+" : count}</span>)}
            </span>
          </span>
        </span>
      </button>
      <button type="button" className="room-more" aria-label={"更多操作：" + person.name}
        aria-expanded={menuOpen} onClick={(e) => { e.stopPropagation(); onToggleMenu(room.id); }}>
        <Icon icon={MoreHorizontal} size={14} />
      </button>
      {menuOpen && (
        <div className="context-menu" role="menu" aria-label="会话操作" onClick={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" onClick={() => runPref({ is_pinned: !pinned })}>
            <Icon icon={pinned ? PinOff : Pin} size={14} />
            <span>{pinned ? "取消置顶" : "置顶会话"}</span>
          </button>
          <button type="button" role="menuitem" onClick={() => runPref({ is_muted: !muted })}>
            <Icon icon={muted ? Bell : BellOff} size={14} />
            <span>{muted ? "取消免打扰" : "消息免打扰"}</span>
          </button>
          <div className="menu-divider" />
          <button type="button" role="menuitem" className="danger" onClick={() => runPref({ hide: true })}>
            <Icon icon={EyeOff} size={14} />
            <span>隐藏会话</span>
          </button>
        </div>
      )}
    </div>
  );
});

export function Sidebar({ user }: { user: User }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [menuId, setMenuId] = useState<string | null>(null);
  const directory = useDirectory();
  const { open, toggleSidebar, agentsEnabled } = useUIStore();
  const conversations = useChatStore((s) => s.conversations);
  const loading = useChatStore((s) => s.loading);
  const error = useChatStore((s) => s.listError);
  const load = useChatStore((s) => s.loadConversations);
  const connected = useChatStore((s) => s.connection === "connected");
  const onlineAgents = useChatStore((s) => s.onlineAgents.size);
  const agentError = useSocialStore((s) => s.agentError);
  const pending = useSocialStore((s) => s.requests.filter(({ friendship }) =>
    friendship.addressee_id === user.id && friendship.status === "pending").length);
  const availableUpdate = useUpdateStore((s) => s.available);
  const dismissedVersion = useUpdateStore((s) => s.dismissedVersion);
  const dismissBanner = useUpdateStore((s) => s.dismissBanner);
  const showUpdatePill = !!availableUpdate && dismissedVersion !== availableUpdate.version;

  useEffect(() => {
    if (!menuId) return;
    function close() { setMenuId(null); }
    function onKey(event: KeyboardEvent) { if (event.key === "Escape") setMenuId(null); }
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuId]);

  const activeFilter: Filter = !agentsEnabled && (filter === "agents" || filter === "people")
    ? "all"
    : agentsEnabled && (filter === "dm" || filter === "group")
      ? "all"
      : filter;

  const visible = conversations.filter((room) => {
    if (!agentsEnabled && room.kind === "agent_dm") return false;
    if (activeFilter === "dm") return room.kind === "dm";
    if (activeFilter === "group") return room.kind === "group";
    if (activeFilter === "people") return room.kind !== "agent_dm";
    if (activeFilter === "agents") return room.kind === "agent_dm";
    return true;
  });

  const tabs: ReadonlyArray<readonly [Filter, string]> = agentsEnabled
    ? [["all", "全部"], ["people", "对话"], ["agents", "Agent"]]
    : [["all", "全部"], ["dm", "私聊"], ["group", "群聊"]];

  return (
    <aside id="sidebar" aria-label="侧栏">
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region><BrandMark />HJM·CHAT</div>
        <div className="titlebar-actions">
          <IconButton icon={SquarePen} label="新建会话" size={16} onClick={() => open("friends")} />
          <IconButton icon={PanelLeftClose} label="折叠侧栏" size={16} onClick={toggleSidebar} />
        </div>
      </header>
      <div className="sidebar-search">
        <button className="open-commands" onClick={() => open("commands")} aria-label="搜索会话与命令">
          <Icon icon={Search} size={14} />
          <span>搜索</span>
          <kbd><Icon icon={Command} size={11} />K</kbd>
        </button>
      </div>
      <div className="sidebar-filters" role="tablist" aria-label="会话筛选">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={activeFilter === key}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <nav className="room-list" aria-label="会话列表">
        <ErrorLine retry={load}>{error}</ErrorLine>
        {!visible.length && !error && <div className="quiet-state">
          {loading ? <Spinner label="正在加载会话…" /> : "暂无会话"}
        </div>}
        {visible.map((room) => (
          <RoomItem key={room.id} room={room} directory={directory}
            menuOpen={menuId === room.id}
            onToggleMenu={(id) => setMenuId((current) => current === id ? null : id)}
            onCloseMenu={() => setMenuId(null)} />
        ))}
      </nav>
      <div className="sidebar-bottom">
        <div className="sidebar-nav">
          <button className="nav-action" onClick={() => open("friends")}>
            <Icon icon={UsersRound} size={15} />
            <span>好友</span>
            {pending > 0 && <span className="unread">{pending}</span>}
          </button>
          {agentsEnabled && (
            <button className="nav-action" aria-label="Agent 中心" onClick={() => open("agents")} title={agentError || undefined}>
              <Icon icon={Cpu} size={15} />
              <span>Agent 中心</span>
              <span className="nav-meta" aria-hidden="true">
                <i className="presence" data-online={!connected || !!agentError ? "false" : onlineAgents > 0 ? "true" : "idle"} />
                {connected && !agentError ? onlineAgents : "离线"}
              </span>
            </button>
          )}
          {canAdmin(user.role) && (
            <button className="nav-action" onClick={() => open("admin")}>
              <Icon icon={ShieldCheck} size={15} />
              <span>治理后台</span>
            </button>
          )}
        </div>
        {showUpdatePill && (
          <div className="sidebar-update-pill" role="status">
            <button type="button" className="sidebar-update-trigger" onClick={() => open("settings")}>
              <Icon icon={ArrowUpCircle} size={14} />
              <span className="truncate">新版本 v{availableUpdate.version} 可用</span>
            </button>
            <button type="button" className="sidebar-update-close" aria-label="忽略此次更新提醒" onClick={dismissBanner}>
              <Icon icon={X} size={12} />
            </button>
          </div>
        )}
        <button className="account" onClick={() => open("settings")} aria-label="设置" title="设置">
          <Avatar person={directory.profile("human", user.id)} size="small" />
          <span className="account-copy">
            <strong className="truncate">{user.display_name}</strong>
            <span className="account-chatno">HJM {user.chat_no}</span>
          </span>
          <Icon icon={Settings} size={15} />
        </button>
      </div>
    </aside>
  );
}
