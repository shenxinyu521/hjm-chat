import { Fragment, useState, type FormEvent } from "react";
import { ChevronDown, ChevronRight, Filter, RotateCcw, ScrollText } from "lucide-react";
import { useAdminStore } from "../stores/adminStore";
import { compactId, EmptyState, ErrorBanner, formatDateTime, formatShortDateTime, Pager, Spinner } from "./primitives";

export function AuditLogsPage() {
  const {
    auditLogs, auditTotal, auditOffset, auditLimit, auditAction, auditActorId,
    auditLoading, auditError, loadAuditLogs,
  } = useAdminStore();

  const [actionInput, setActionInput] = useState(auditAction);
  const [actorInput, setActorInput] = useState(auditActorId);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  function applyFilters(event: FormEvent) {
    event.preventDefault();
    setExpandedId(null);
    void loadAuditLogs({ action: actionInput, actorId: actorInput, offset: 0 });
  }

  function resetFilters() {
    setActionInput("");
    setActorInput("");
    setExpandedId(null);
    void loadAuditLogs({ action: "", actorId: "", offset: 0 });
  }

  return (
    <>
      <form className="toolbar" onSubmit={applyFilters}>
        <div className="input-group" style={{ width: 230 }}>
          <Filter size={13} aria-hidden="true" />
          <input
            value={actionInput}
            aria-label="按操作类型筛选"
            placeholder="操作类型（如 admin.user）"
            onChange={(e) => setActionInput(e.target.value)}
          />
        </div>
        <div className="input-group" style={{ width: 270 }}>
          <input
            className="mono"
            value={actorInput}
            aria-label="按操作者 UUID 筛选"
            placeholder="操作者 UUID（可选）"
            onChange={(e) => setActorInput(e.target.value)}
          />
        </div>
        <button type="submit" className="btn small primary" disabled={auditLoading}>筛选</button>
        {(actionInput || actorInput || auditAction || auditActorId) && (
          <button type="button" className="btn small" disabled={auditLoading} onClick={resetFilters}>
            <RotateCcw size={13} aria-hidden="true" />
            重置
          </button>
        )}
        <span className="toolbar-spacer text-xs muted mono">共 {auditTotal} 条记录</span>
      </form>

      <ErrorBanner message={auditError} onRetry={() => void loadAuditLogs()} />

      <section className="card">
        {auditLoading && !auditLogs.length ? (
          <div className="empty-block"><Spinner label="正在加载审计日志…" /></div>
        ) : !auditLogs.length ? (
          <EmptyState
            icon={<ScrollText size={20} />}
            title="暂无匹配的审计日志"
            subtitle={auditAction || auditActorId ? "调整筛选条件后重试。" : "管理操作与审批事件将记录在此处。"}
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>操作</th>
                    <th>操作者</th>
                    <th>目标</th>
                    <th>来源 IP</th>
                    <th className="align-right">元数据</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLogs.map((log) => {
                    const expanded = expandedId === log.id;
                    const hasMetadata = log.metadata && Object.keys(log.metadata).length > 0;
                    return (
                      <Fragment key={log.id}>
                        <tr>
                          <td className="nowrap">
                            <time dateTime={log.created_at} title={formatDateTime(log.created_at)}>{formatShortDateTime(log.created_at)}</time>
                          </td>
                          <td><code>{log.action}</code></td>
                          <td className="mono secondary nowrap" title={log.actor_id ?? ""}>
                            {log.actor_kind} {compactId(log.actor_id)}
                          </td>
                          <td className="mono secondary nowrap" title={log.target_id}>
                            {log.target_type} {compactId(log.target_id)}
                          </td>
                          <td className="mono muted nowrap">{log.ip_address || "—"}</td>
                          <td className="align-right nowrap">
                            {hasMetadata ? (
                              <button
                                type="button"
                                className="link-btn secondary"
                                aria-expanded={expanded}
                                onClick={() => setExpandedId(expanded ? null : log.id)}
                              >
                                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                {expanded ? "收起详情" : "查看详情"}
                              </button>
                            ) : (
                              <span className="text-xs muted">—</span>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="subrow">
                            <td colSpan={6}>
                              <pre className="audit-meta-pre">{JSON.stringify(log.metadata, null, 2)}</pre>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pager
              offset={auditOffset}
              limit={auditLimit}
              total={auditTotal}
              loading={auditLoading}
              onChange={(next) => void loadAuditLogs({ offset: next })}
            />
          </>
        )}
      </section>
    </>
  );
}
