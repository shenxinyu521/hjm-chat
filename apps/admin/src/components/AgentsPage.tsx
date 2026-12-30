import { useState } from "react";
import { Cpu } from "lucide-react";
import type { Agent, AgentStatus } from "@hjm/protocol";
import { useAdminStore } from "../stores/adminStore";
import {
  ConfirmButton, EmptyState, ErrorBanner, formatDateTime, initials, Pager, Spinner,
} from "./primitives";

const statusTabs: ReadonlyArray<{ value: AgentStatus | ""; label: string }> = [
  { value: "", label: "全部" },
  { value: "active", label: "正常" },
  { value: "disabled", label: "已停用" },
  { value: "revoked", label: "已吊销" },
];

const statusMeta: Record<Agent["status"], { label: string; tone: "success" | "warning" | "danger" }> = {
  active: { label: "正常", tone: "success" },
  disabled: { label: "已停用", tone: "warning" },
  revoked: { label: "已吊销", tone: "danger" },
};

const modeLabels: Record<Agent["mode"], string> = {
  reverse_ws: "反向 WebSocket (HAP)",
  webhook: "Webhook",
  local_mcp: "本地 MCP",
};

export function AgentsPage() {
  const {
    agents, agentsTotal, agentsOffset, agentsLimit, agentsStatus, agentsLoading, agentsError,
    loadAgents, revokeAgent,
  } = useAdminStore();
  const [revokingId, setRevokingId] = useState<string | null>(null);

  async function handleRevoke(id: string) {
    setRevokingId(id);
    try {
      await revokeAgent(id);
    } catch {
      // Error surfaced via agentsError.
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Agent 状态筛选">
          {statusTabs.map(({ value, label }) => (
            <button
              key={label}
              type="button"
              aria-pressed={agentsStatus === value}
              onClick={() => void loadAgents({ status: value, offset: 0 })}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="toolbar-spacer text-xs muted mono">共 {agentsTotal} 个 Agent</span>
      </div>

      <ErrorBanner message={agentsError} onRetry={() => void loadAgents()} />

      <section className="card">
        {agentsLoading && !agents.length ? (
          <div className="empty-block"><Spinner label="正在加载 Agent 列表…" /></div>
        ) : !agents.length ? (
          <EmptyState
            icon={<Cpu size={20} />}
            title="暂无 Agent 记录"
            subtitle={agentsStatus ? "当前状态筛选下没有匹配的 Agent。" : "用户注册外部或本地 Agent 后将展示在此处。"}
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>凭证前缀</th>
                    <th>接入模式</th>
                    <th>状态</th>
                    <th>最近在线</th>
                    <th className="align-right">治理操作</th>
                  </tr>
                </thead>
                <tbody>
                  {agents.map((agent) => {
                    const meta = statusMeta[agent.status];
                    return (
                      <tr key={agent.id}>
                        <td>
                          <div className="entity-cell">
                            <span className="avatar agent" aria-hidden="true">
                              {initials(agent.handle || agent.display_name)}
                            </span>
                            <div className="entity-copy">
                              <strong className="truncate">{agent.display_name}</strong>
                              <span className="mono truncate">@{agent.handle}</span>
                            </div>
                          </div>
                        </td>
                        <td><code className="secondary">{agent.token_prefix}…</code></td>
                        <td className="secondary">{modeLabels[agent.mode]}</td>
                        <td>
                          <span className={`badge ${meta.tone}`}>
                            <i className="status-dot" data-tone={meta.tone} />
                            {meta.label}
                          </span>
                        </td>
                        <td>
                          {agent.last_seen_at
                            ? <time dateTime={agent.last_seen_at}>{formatDateTime(agent.last_seen_at)}</time>
                            : <span className="muted">从未连接</span>}
                        </td>
                        <td className="align-right">
                          {agent.status !== "revoked" ? (
                            <ConfirmButton
                              label="吊销凭证"
                              confirmLabel="确认吊销"
                              busy={revokingId === agent.id}
                              onConfirm={() => handleRevoke(agent.id)}
                            />
                          ) : (
                            <span className="text-xs muted">已吊销</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pager
              offset={agentsOffset}
              limit={agentsLimit}
              total={agentsTotal}
              loading={agentsLoading}
              onChange={(next) => void loadAgents({ offset: next })}
            />
          </>
        )}
      </section>
    </>
  );
}
