import { memo, useState } from "react";
import {
  Command, Cpu, PanelLeftClose, Search, Settings, ShieldCheck, SquarePen, UsersRound,
} from "lucide-react";
import type { Conversation, User } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { useSocialStore } from "../../stores/socialStore";
import { unread } from "../../stores/timeline";
import { useUIStore } from "../../stores/uiStore";
import { Avatar, BrandMark, ErrorLine, Icon, IconButton, Spinner } from "../common";
import { canAdmin, timeLabel, useDirectory, type Directory } from "../directory";

type Filter = "all" | "people" | "agents";

function previewText(text: string) {
  return text.slice(0, 240)
    .replace(/```[^\n]*\n?/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}

const RoomItem = memo(function RoomItem({ room, directory }: { room: Conversation; directory: Directory }) {
  const person = directory.room(room);
  const active = useChatStore((s) => s.activeId === room.id);
  const last = useChatStore((s) => s.timelines[room.id]?.messages.at(-1));
  const draft = useChatStore((s) => s.drafts[room.id]);
  const typing = useChatStore((s) => s.typing[room.id]?.length);
  const select = useChatStore((s) => s.select);
  const count = unread(room, directory.me);
  const fallback = room.kind === "group" ? (room.members?.length ?? 0) + " 位成员"
    : person.handle ? "@" + person.handle : room.kind === "dm" ? "单聊" : "Agent";
  const preview = last && (last.delivery || last.seq === room.last_seq)
    ? last.status === "recalled" ? "消息已撤回" : previewText(last.plain_text) || (last.status === "streaming" ? "正在输出…" : "结构化消息")
    : fallback;

  return (
    <button className="room-item" aria-current={active ? "page" : undefined} onClick={() => {
      select(room.id);
      useUIStore.getState().focusChat();
    }}>
      <Avatar person={person} />
      <span className="room-lines">
        <span className="room-line">
          <strong className="truncate">{person.name}</strong>
          {room.last_message_at && <time dateTime={room.last_message_at}>{timeLabel(room.last_message_at)}</time>}
        </span>
        <span className="room-line">
          <span className="truncate">
            {typing ? <span className="typing-label">正在输入…</span>
              : !active && draft ? <><span className="warning">草稿 </span>{draft}</>
                : preview}
          </span>
          {count > 0 && <span className="unread" aria-label={count + " 条未读"}>{count > 99 ? "99+" : count}</span>}
        </span>
      </span>
    </button>
  );
});

export function Sidebar({ user }: { user: User }) {
  const [filter, setFilter] = useState<Filter>("all");
  const directory = useDirectory();
  const { open, toggleSidebar } = useUIStore();
  const conversations = useChatStore((s) => s.conversations);
  const loading = useChatStore((s) => s.loading);
  const error = useChatStore((s) => s.listError);
  const load = useChatStore((s) => s.loadConversations);
  const connected = useChatStore((s) => s.connection === "connected");
  const onlineAgents = useChatStore((s) => s.onlineAgents.size);
  const agentError = useSocialStore((s) => s.agentError);
  const pending = useSocialStore((s) => s.requests.filter(({ friendship }) =>
    friendship.addressee_id === user.id && friendship.status === "pending").length);

  const visible = conversations.filter((room) => {
    if (filter === "people") return room.kind !== "agent_dm";
    if (filter === "agents") return room.kind === "agent_dm";
    return true;
  });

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
        {([
          ["all", "全部"],
          ["people", "对话"],
          ["agents", "Agent"],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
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
        {visible.map((room) => <RoomItem key={room.id} room={room} directory={directory} />)}
      </nav>
      <div className="sidebar-bottom">
        <div className="sidebar-nav">
          <button className="nav-action" onClick={() => open("friends")}>
            <Icon icon={UsersRound} size={15} />
            <span>好友</span>
            {pending > 0 && <span className="unread">{pending}</span>}
          </button>
          <button className="nav-action" aria-label="Agent 中心" onClick={() => open("agents")} title={agentError || undefined}>
            <Icon icon={Cpu} size={15} />
            <span>Agent 中心</span>
            <span className="nav-meta" aria-hidden="true">
              <i className="presence" data-online={!connected || !!agentError ? "false" : onlineAgents > 0 ? "true" : "idle"} />
              {connected && !agentError ? onlineAgents : "离线"}
            </span>
          </button>
          {canAdmin(user.role) && (
            <button className="nav-action" onClick={() => open("admin")}>
              <Icon icon={ShieldCheck} size={15} />
              <span>治理后台</span>
            </button>
          )}
        </div>
        <button className="account" onClick={() => open("settings")} aria-label="设置" title="设置">
          <Avatar person={directory.profile("human", user.id)} size="small" />
          <span className="truncate">{user.display_name}</span>
          <Icon icon={Settings} size={15} />
        </button>
      </div>
    </aside>
  );
}
