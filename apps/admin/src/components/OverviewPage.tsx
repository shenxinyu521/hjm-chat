import { useState } from "react";
import {
  Activity, ArrowRight, Cpu, MessageSquareText, ScrollText, ShieldCheck, Ticket, Users,
} from "lucide-react";
import type { RegistrationMode } from "@hjm/protocol";
import { useAdminStore } from "../stores/adminStore";
import { compactId, EmptyState, ErrorBanner, formatDateTime, formatShortDateTime, Spinner } from "./primitives";

export type AdminSection = "overview" | "users" | "invites" | "agents" | "audit" | "settings";

export function OverviewPage({ onNavigate }: { onNavigate: (section: AdminSection) => void }) {
  const {
    overview, settings, overviewLoading, overviewError, loadOverview, updateRegistrationMode,
    auditLogs, auditLoading,
  } = useAdminStore();
  const [updatingMode, setUpdatingMode] = useState(false);
  const mode = settings?.registration_mode.mode;

  async function switchMode(next: RegistrationMode) {
    if (!mode || mode === next || updatingMode) return;
    setUpdatingMode(true);
    try {
      await updateRegistrationMode(next);
    } catch {
      // Error surfaced via overviewError.
    } finally {
      setUpdatingMode(false);
    }
  }

  return (
    <>
      <ErrorBanner message={overviewError} onRetry={() => void loadOverview()} />

      <section className="kpi-grid" aria-label="系统运行概览">
        <div className="kpi-card">
          <div className="kpi-top">
            <span>用户总数</span>
            <Users size={15} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="kpi-value">{overview ? overview.user_count : "—"}</div>
          <span className="kpi-sub">全部已注册真人账号</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-top">
            <span>在线连接</span>
            <Activity size={15} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="kpi-value">{overview ? overview.online_connections : "—"}</div>
          <span className="kpi-sub">当前活跃客户端 WS</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-top">
            <span>在线 Agent</span>
            <Cpu size={15} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="kpi-value">{overview ? overview.online_agents : "—"}</div>
          <span className="kpi-sub">活跃反向 HAP 长连接</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-top">
            <span>今日消息</span>
            <MessageSquareText size={15} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="kpi-value">{overview ? overview.messages_today : "—"}</div>
          <span className="kpi-sub">当日已落库消息总数</span>
        </div>
      </section>

      <div className="overview-grid">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>注册准入控制</h2>
              <p>实时切换新用户注册门槛，立即生效并记录审计日志。</p>
            </div>
            {overviewLoading && <Spinner label="" />}
          </div>
          <div className="card-body flex flex-col gap-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">
                  当前策略：{mode === "invite_only" ? "仅限邀请注册" : mode === "open" ? "开放注册" : "加载中…"}
                </div>
                <div className="text-xs secondary mt-1">
                  {mode === "invite_only"
                    ? "新用户必须持有有效邀请码方可完成注册。"
                    : "任意用户可直接注册并获发专属 HJM 号。"}
                </div>
              </div>
              <div className="segmented" role="group" aria-label="快速切换注册模式">
                <button
                  type="button"
                  aria-pressed={mode === "open"}
                  disabled={!mode || updatingMode || mode === "open"}
                  onClick={() => void switchMode("open")}
                >
                  开放注册
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "invite_only"}
                  disabled={!mode || updatingMode || mode === "invite_only"}
                  onClick={() => void switchMode("invite_only")}
                >
                  仅限邀请
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs muted pt-3" style={{ borderTop: "1px solid var(--border-divider)" }}>
              <ShieldCheck size={14} aria-hidden="true" />
              <span>所有治理配置变更均在 PostgreSQL 事务中原子写入审计日志。</span>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <div>
              <h2>高频治理入口</h2>
              <p>直达成员、靓号、邀请码与安全审计。</p>
            </div>
          </div>
          <div className="quick-links">
            <button type="button" className="quick-link" onClick={() => onNavigate("users")}>
              <Users size={16} aria-hidden="true" />
              <span className="quick-link-copy">
                <strong>用户管理与靓号分配</strong>
                <span>检索成员、封禁或解封账号、手动分配保留靓号</span>
              </span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
            <button type="button" className="quick-link" onClick={() => onNavigate("invites")}>
              <Ticket size={16} aria-hidden="true" />
              <span className="quick-link-copy">
                <strong>邀请码签发</strong>
                <span>创建单次或多次邀请码并跟踪核销进度</span>
              </span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
            <button type="button" className="quick-link" onClick={() => onNavigate("agents")}>
              <Cpu size={16} aria-hidden="true" />
              <span className="quick-link-copy">
                <strong>Agent 凭证治理</strong>
                <span>查看全部接入 Agent 状态并一键吊销异常凭证</span>
              </span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>近期审计轨迹</h2>
            <p>最近发生的管理与审批安全事件。</p>
          </div>
          <button type="button" className="link-btn" onClick={() => onNavigate("audit")}>
            查看全部
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>
        {auditLoading && !auditLogs.length ? (
          <div className="empty-block"><Spinner label="正在加载审计日志…" /></div>
        ) : !auditLogs.length ? (
          <EmptyState icon={<ScrollText size={20} />} title="暂无审计记录" subtitle="执行管理或审批操作后将自动出现在此处。" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作</th>
                  <th>操作者</th>
                  <th>目标</th>
                  <th>来源 IP</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.slice(0, 6).map((log) => (
                  <tr key={log.id}>
                    <td><time dateTime={log.created_at} title={formatDateTime(log.created_at)}>{formatShortDateTime(log.created_at)}</time></td>
                    <td><code>{log.action}</code></td>
                    <td className="mono secondary" title={log.actor_id ?? ""}>{log.actor_kind} {compactId(log.actor_id)}</td>
                    <td className="mono secondary" title={log.target_id}>{log.target_type} {compactId(log.target_id)}</td>
                    <td className="mono muted">{log.ip_address || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
