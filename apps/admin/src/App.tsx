import { useEffect, useState } from "react";
import {
  Cpu, LayoutDashboard, LogOut, RefreshCw, ScrollText, SlidersHorizontal, Ticket, Users,
} from "lucide-react";
import type { User } from "@hjm/protocol";
import { AgentsPage } from "./components/AgentsPage";
import { AuditLogsPage } from "./components/AuditLogsPage";
import { InvitesPage } from "./components/InvitesPage";
import { LoginView } from "./components/LoginView";
import { OverviewPage, type AdminSection } from "./components/OverviewPage";
import { avatarTone, BrandMark, initials, ThemeSwitch } from "./components/primitives";
import { SettingsPage } from "./components/SettingsPage";
import { UsersPage } from "./components/UsersPage";
import { useAppearance } from "./lib/appearance";
import { useAdminAuthStore } from "./stores/adminAuthStore";
import { useAdminStore } from "./stores/adminStore";

const navItems: ReadonlyArray<{
  id: AdminSection;
  label: string;
  subtitle: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: "overview", label: "概览", subtitle: "实时运行指标与治理摘要", icon: LayoutDashboard },
  { id: "users", label: "用户治理", subtitle: "账号状态控制与保留靓号分配", icon: Users },
  { id: "invites", label: "邀请码", subtitle: "签发与核销注册邀请凭证", icon: Ticket },
  { id: "agents", label: "Agent 治理", subtitle: "管理接入机器人状态与凭证吊销", icon: Cpu },
  { id: "audit", label: "审计日志", subtitle: "全量不可篡改的管理与审批轨迹", icon: ScrollText },
  { id: "settings", label: "系统配置", subtitle: "注册准入策略与安全基线", icon: SlidersHorizontal },
];

function AdminShell({ user }: { user: User }) {
  const [section, setSection] = useState<AdminSection>("overview");
  const logout = useAdminAuthStore((s) => s.logout);
  const overview = useAdminStore((s) => s.overview);
  const loading = useAdminStore((s) => (
    section === "overview" ? s.overviewLoading || s.auditLoading
      : section === "users" ? s.usersLoading
        : section === "invites" ? s.invitesLoading
          : section === "agents" ? s.agentsLoading
            : section === "audit" ? s.auditLoading
              : s.overviewLoading
  ));

  useEffect(() => {
    const store = useAdminStore.getState();
    void store.loadOverview();
    void store.loadAuditLogs({ offset: 0 });
  }, []);

  function navigate(next: AdminSection) {
    setSection(next);
    const store = useAdminStore.getState();
    if (next === "overview") {
      void store.loadOverview();
      void store.loadAuditLogs({ offset: 0 });
    } else if (next === "users") {
      void store.loadUsers();
    } else if (next === "invites") {
      void store.loadInvites();
    } else if (next === "agents") {
      void store.loadAgents();
    } else if (next === "audit") {
      void store.loadAuditLogs();
    } else if (next === "settings") {
      void store.loadOverview();
    }
  }

  function refreshCurrent() {
    navigate(section);
  }

  const activeNav = navItems.find((item) => item.id === section) ?? navItems[0]!;

  return (
    <div className="admin-shell">
      <aside className="admin-rail" aria-label="治理导航">
        <div className="rail-header">
          <div className="brand">
            <BrandMark />
            <span>HJM·CHAT</span>
            <span className="brand-tag">ADMIN</span>
          </div>
        </div>

        <nav className="rail-nav" aria-label="功能模块">
          {navItems.map(({ id, label, icon: Glyph }) => (
            <button
              key={id}
              type="button"
              className="rail-item"
              aria-current={section === id ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              <Glyph size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>{label}</span>
              {id === "users" && overview && <span className="rail-count">{overview.user_count}</span>}
              {id === "agents" && overview && <span className="rail-count">{overview.online_agents}</span>}
            </button>
          ))}
        </nav>

        <div className="rail-footer">
          <div className="rail-theme-row">
            <span>外观</span>
            <ThemeSwitch compact />
          </div>
          <div className="admin-identity">
            <span className="avatar" data-tone={avatarTone(user.id)} aria-hidden="true">
              {initials(user.display_name)}
            </span>
            <div className="admin-identity-copy">
              <div className="admin-identity-head">
                <strong className="truncate">{user.display_name}</strong>
                <span className="admin-role-tag">{user.role === "owner" ? "所有者" : "管理员"}</span>
              </div>
              <span className="mono truncate">HJM {user.chat_no}</span>
            </div>
            <button
              type="button"
              className="icon-btn danger"
              aria-label="退出登录"
              title="退出登录"
              onClick={() => void logout()}
            >
              <LogOut size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>

      <main className="admin-main">
        <header className="stage-header">
          <div className="stage-title">
            <h1>{activeNav.label}</h1>
            <span className="truncate">{activeNav.subtitle}</span>
          </div>
          <button
            type="button"
            className="btn small"
            disabled={loading}
            onClick={refreshCurrent}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} aria-hidden="true" />
            刷新
          </button>
        </header>

        <div className="stage-body">
          {section === "overview" && <OverviewPage onNavigate={navigate} />}
          {section === "users" && <UsersPage currentUser={user} />}
          {section === "invites" && <InvitesPage />}
          {section === "agents" && <AgentsPage />}
          {section === "audit" && <AuditLogsPage />}
          {section === "settings" && <SettingsPage />}
        </div>
      </main>
    </div>
  );
}

export function App() {
  useAppearance();
  const { session, phase, restore } = useAdminAuthStore();

  useEffect(() => {
    void restore();
  }, [restore]);

  if (phase === "authenticated" && session) {
    return <AdminShell user={session.user} />;
  }
  return <LoginView />;
}
