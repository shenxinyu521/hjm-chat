import { useState, type FormEvent } from "react";
import { Check, Plus, Ticket } from "lucide-react";
import { useAdminStore } from "../stores/adminStore";
import { CopyButton, EmptyState, ErrorBanner, formatDateTime, formatShortDateTime, Pager, Spinner } from "./primitives";

const expiryPresets = [
  { value: "", label: "长期有效" },
  { value: "24", label: "24 小时后过期" },
  { value: "168", label: "7 天后过期" },
  { value: "720", label: "30 天后过期" },
] as const;

export function InvitesPage() {
  const {
    invites, invitesTotal, invitesOffset, invitesLimit, invitesLoading, invitesError,
    lastCreatedInvite, loadInvites, createInvite,
  } = useAdminStore();

  const [maxUses, setMaxUses] = useState("1");
  const [expiryHours, setExpiryHours] = useState("");
  const [creating, setCreating] = useState(false);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const uses = Number.parseInt(maxUses, 10);
    if (!Number.isInteger(uses) || uses < 1 || creating) return;
    const hours = expiryHours ? Number.parseInt(expiryHours, 10) : 0;
    const expires_at = hours > 0 ? new Date(Date.now() + hours * 3600_000).toISOString() : undefined;
    setCreating(true);
    try {
      await createInvite(expires_at ? { max_uses: uses, expires_at } : { max_uses: uses });
    } catch {
      // Error surfaced via invitesError.
    } finally {
      setCreating(false);
    }
  }

  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>生成新邀请码</h2>
            <p>支持单次或多人复用邀请码，可选有效期；仅限邀请模式下注册必备。</p>
          </div>
        </div>
        <div className="card-body">
          <form className="invite-creator" onSubmit={(e) => void handleCreate(e)}>
            <label className="field">
              最大使用次数
              <input
                className="input mono"
                type="number"
                min={1}
                max={2147483647}
                value={maxUses}
                required
                disabled={creating}
                onChange={(e) => setMaxUses(e.target.value)}
              />
            </label>
            <label className="field">
              有效期
              <select
                className="select"
                value={expiryHours}
                disabled={creating}
                onChange={(e) => setExpiryHours(e.target.value)}
              >
                {expiryPresets.map((item) => (
                  <option key={item.label} value={item.value}>{item.label}</option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn primary" disabled={creating}>
              <Plus size={15} aria-hidden="true" />
              {creating ? "生成中…" : "生成邀请码"}
            </button>
          </form>
        </div>
      </section>

      {lastCreatedInvite && (
        <div className="success-banner" role="status">
          <Check size={15} aria-hidden="true" />
          <span>已签发新邀请码：</span>
          <code>{lastCreatedInvite}</code>
          <CopyButton text={lastCreatedInvite} label="复制邀请码" />
        </div>
      )}

      <ErrorBanner message={invitesError} onRetry={() => void loadInvites()} />

      <section className="card">
        {invitesLoading && !invites.length ? (
          <div className="empty-block"><Spinner label="正在加载邀请码…" /></div>
        ) : !invites.length ? (
          <EmptyState icon={<Ticket size={20} />} title="暂无邀请码" subtitle="使用上方表单生成首个邀请码。" />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>邀请码</th>
                    <th>使用进度</th>
                    <th>到期时间</th>
                    <th>创建时间</th>
                    <th className="align-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {invites.map((invite) => {
                    const pct = invite.max_uses > 0 ? Math.min(100, Math.round((invite.used_count / invite.max_uses) * 100)) : 0;
                    const exhausted = invite.used_count >= invite.max_uses;
                    return (
                      <tr key={invite.code}>
                        <td>
                          <div className="invite-code-cell">
                            <code className="invite-code-text truncate" title={invite.code}>{invite.code}</code>
                            {lastCreatedInvite === invite.code && <span className="badge success">新生成</span>}
                            {exhausted && <span className="badge neutral">已用尽</span>}
                          </div>
                        </td>
                        <td>
                          <div className="usage-cell">
                            <div className="usage-bar" aria-hidden="true">
                              <span style={{ width: `${pct}%` }} />
                            </div>
                            <span className="mono text-xs secondary nowrap">{invite.used_count} / {invite.max_uses}</span>
                          </div>
                        </td>
                        <td className="nowrap">
                          {invite.expires_at
                            ? <time dateTime={invite.expires_at} title={formatDateTime(invite.expires_at)}>{formatShortDateTime(invite.expires_at)}</time>
                            : <span className="muted">长期有效</span>}
                        </td>
                        <td className="nowrap">
                          <time dateTime={invite.created_at} title={formatDateTime(invite.created_at)}>{formatShortDateTime(invite.created_at)}</time>
                        </td>
                        <td className="align-right">
                          <CopyButton text={invite.code} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pager
              offset={invitesOffset}
              limit={invitesLimit}
              total={invitesTotal}
              loading={invitesLoading}
              onChange={(next) => void loadInvites(next)}
            />
          </>
        )}
      </section>
    </>
  );
}
