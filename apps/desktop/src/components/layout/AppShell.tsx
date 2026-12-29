import { useEffect } from "react";
import {
  ChevronRight, Cpu, PanelLeftOpen, PanelRightClose, PanelRightOpen,
  RefreshCw, UserRoundPlus, UsersRound, WifiOff, X,
} from "lucide-react";
import type { Conversation, User } from "@hjm/protocol";
import { socket, useChatStore } from "../../stores/chatStore";
import { useSocialStore } from "../../stores/socialStore";
import { useUIStore } from "../../stores/uiStore";
import { Composer } from "../chat/Composer";
import { MessageList } from "../chat/MessageList";
import { Avatar, ErrorLine, Icon, IconButton, IdPill, Spinner } from "../common";
import { canAdmin, useDirectory } from "../directory";
import { InspectorPane } from "../inspector/InspectorPane";
import { AdminDrawer } from "../modals/AdminDrawer";
import { AgentsModal } from "../modals/AgentsModal";
import { CommandPalette } from "../modals/CommandPalette";
import { Lightbox } from "../modals/Lightbox";
import { SettingsModal } from "../modals/SettingsModal";
import { SocialModal } from "../modals/SocialModal";
import { WelcomeChatNoModal } from "../modals/WelcomeChatNoModal";
import { Sidebar } from "./Sidebar";

function ConnectionBanner() {
  const connection = useChatStore((s) => s.connection);
  const notice = useChatStore((s) => s.notice);
  if (connection === "connected" && !notice) return null;
  return (
    <div className="connection-banner" role="status">
      {connection !== "connected" ? <>
        <Icon icon={connection === "offline" ? WifiOff : RefreshCw} size={14}
          className={connection === "offline" ? "" : "spin"} />
        {connection === "offline" ? "网络已断开" : connection === "connecting" ? "正在连接…" : "连接中断，正在重连…"}
        {connection !== "connecting" && <button className="link" onClick={socket.reconnect}>立即重连</button>}
      </> : <>{notice}<IconButton icon={X} label="关闭提示" onClick={() => useChatStore.setState({ notice: "" })} /></>}
    </div>
  );
}

function RoomTitle({ conversation }: { conversation: Conversation }) {
  const directory = useDirectory();
  const person = directory.room(conversation);
  const typing = useChatStore((s) => s.typing[conversation.id]);
  const { inspectorOpen, toggleInspector } = useUIStore();
  return (
    <>
      <div className="room-title" data-tauri-drag-region>
        <Avatar person={person} size="small" />
        <div className="room-heading">
          <h1 className="truncate">{person.name}</h1>
          {conversation.disbanded_at && <span className="badge danger">已解散</span>}
          <span className="room-status truncate">
            {typing?.length
              ? <span className="typing-label">{typing.map((actor) => directory.member(actor).name).join("、")} 正在输入…</span>
              : person.kind === "group"
                ? [(conversation.members?.length ?? 0) + " 位成员", person.groupNo ? "群号 " + person.groupNo : ""].filter(Boolean).join(" · ")
                : person.kind === "agent" && person.handle
                  ? `@${person.handle} · ${person.online ? "在线" : "离线"}`
                  : [person.online ? "在线" : "离线", person.chatNo ? "HJM 号 " + person.chatNo : ""].filter(Boolean).join(" · ")}
          </span>
        </div>
      </div>
      <IconButton icon={inspectorOpen ? PanelRightClose : PanelRightOpen}
        label={inspectorOpen ? "收起会话详情" : "查看会话详情"} aria-expanded={inspectorOpen} onClick={toggleInspector} />
    </>
  );
}

function Welcome({ user }: { user: User }) {
  const loading = useChatStore((s) => s.loading);
  const error = useChatStore((s) => s.listError);
  const load = useChatStore((s) => s.loadConversations);
  const open = useUIStore((s) => s.open);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  if (loading || error) return (
    <div className="empty-state">{loading ? <Spinner /> : <ErrorLine retry={load}>{error}</ErrorLine>}</div>
  );
  return (
    <section className="empty-state welcome">
      <h2>你好，{user.display_name}</h2>
      <p>选择一个会话，或发起新的聊天。</p>
      <div className="welcome-id">
        <IdPill label="我的 HJM 号" value={user.chat_no} />
      </div>
      <div className="welcome-actions" data-cols={agentsEnabled ? 3 : 2}>
        <button onClick={() => open("friends")}>
          <Icon icon={UserRoundPlus} size={16} />
          <span>查找好友</span>
          <Icon icon={ChevronRight} size={14} />
        </button>
        <button onClick={() => open("group")}>
          <Icon icon={UsersRound} size={16} />
          <span>创建群聊</span>
          <Icon icon={ChevronRight} size={14} />
        </button>
        {agentsEnabled && (
          <button onClick={() => open("agents")}>
            <Icon icon={Cpu} size={16} />
            <span>连接 Agent</span>
            <Icon icon={ChevronRight} size={14} />
          </button>
        )}
      </div>
      <p className="welcome-hint">按 <kbd>⌘K</kbd> 快速切换会话与命令</p>
    </section>
  );
}

export function AppShell({ user }: { user: User }) {
  const { modal, open, sidebarOpen, toggleSidebar, inspectorOpen, agentsEnabled } = useUIStore();
  const room = useChatStore((s) => s.conversations.find((c) => c.id === s.activeId));

  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.isComposing) {
        event.preventDefault();
        if (!event.repeat && !useSocialStore.getState().secret) {
          open(useUIStore.getState().modal === "commands" ? null : "commands");
        }
      }
    }
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [open]);

  return (
    <>
      <div className="workspace" data-sidebar={sidebarOpen} data-inspector={!!room && inspectorOpen}>
        {sidebarOpen && <Sidebar user={user} />}
        <main id="main">
          <header className="titlebar conversation-header" data-tauri-drag-region>
            {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="展开侧栏" onClick={toggleSidebar} />}
            {room ? <RoomTitle conversation={room} /> : <h1 data-tauri-drag-region>会话</h1>}
          </header>
          <ConnectionBanner />
          {room ? <>
            <MessageList key={room.id} conversation={room} />
            <Composer key={"composer-" + room.id} conversation={room} />
          </> : <Welcome user={user} />}
        </main>
        {room && inspectorOpen && <InspectorPane key={room.id} conversation={room} />}
      </div>
      {modal === "commands" && <CommandPalette user={user} />}
      {(modal === "friends" || modal === "group") && <SocialModal initialGroup={modal === "group"} user={user} />}
      {modal === "agents" && agentsEnabled && <AgentsModal user={user} />}
      {modal === "settings" && <SettingsModal user={user} />}
      {modal === "admin" && canAdmin(user.role) && <AdminDrawer user={user} />}
      <WelcomeChatNoModal />
      <Lightbox />
    </>
  );
}
