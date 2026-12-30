import { Fragment, useState, type FormEvent } from "react";
import { Check, Copy, Search, Users, X } from "lucide-react";
import type { User, UserStatus } from "@hjm/protocol";
import { useAdminStore } from "../stores/adminStore";
import {
  avatarTone, ConfirmButton, EmptyState, ErrorBanner, formatDateTime, initials, Pager, Spinner,
} from "./primitives";

const statusTabs: ReadonlyArray<{ value: UserStatus | ""; label: string }> = [
  { value: "", label: "全部" },
  { value: "active", label: "正常" },
  { value: "suspended", label: "已封禁" },
];

const roleLabels: Record<User["role"], string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
};

export function UsersPage({ currentUser }: { currentUser: User }) {
  const {
    users, usersTotal, usersOffset, usersLimit, usersQuery, usersStatus, usersLoading, usersError,
    loadUsers, setUserStatus, assignUserChatNo,
  } = useAdminStore();

  const [queryInput, setQueryInput] = useState(usersQuery);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [vanityTargetId, setVanityTargetId] = useState<string | null>(null);
  const [vanityInput, setVanityInput] = useState("");
  const [copiedChatNo, setCopiedChatNo] = useState<string | null>(null);

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setVanityTargetId(null);
    void loadUsers({ q: queryInput, offset: 0 });
  }

  function clearSearch() {
    setQueryInput("");
    setVanityTargetId(null);
    void loadUsers({ q: "", offset: 0 });
  }

  async function handleStatusToggle(user: User) {
    const next: UserStatus = user.status === "active" ? "suspended" : "active";
    setMutatingId(user.id);
    try {
      await setUserStatus(user.id, next);
    } catch {
      // Store surfaces usersError.
    } finally {
      setMutatingId(null);
    }
  }

  async function handleAssignChatNo(event: FormEvent, userId: string) {
    event.preventDefault();
    const trimmed = vanityInput.trim();
    if (!trimmed) return;
    setMutatingId(userId);
    try {
      await assignUserChatNo(userId, trimmed);
      setVanityTargetId(null);
      setVanityInput("");
    } catch {
      // Store surfaces usersError.
    } finally {
      setMutatingId(null);
    }
  }

  async function copyChatNo(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedChatNo(value);
      window.setTimeout(() => setCopiedChatNo((curr) => (curr === value ? null : curr)), 1400);
    } catch {
      // Ignore clipboard failure.
    }
  }

  return (
    <>
      <div className="toolbar">
        <form className="input-group search-box" onSubmit={submitSearch}>
          <Search size={14} aria-hidden="true" />
          <input
            value={queryInput}
            aria-label="搜索用户"
            placeholder="搜索昵称、邮箱或 HJM 号…"
            onChange={(e) => setQueryInput(e.target.value)}
          />
          {queryInput && (
            <button type="button" className="icon-btn" aria-label="清除搜索" onClick={clearSearch}>
              <X size={13} />
            </button>
          )}
          <button type="submit" className="btn small">搜索</button>
        </form>

        <div className="segmented" role="group" aria-label="用户状态筛选">
          {statusTabs.map(({ value, label }) => (
            <button
              key={label}
              type="button"
              aria-pressed={usersStatus === value}
              onClick={() => {
                setVanityTargetId(null);
                void loadUsers({ status: value, offset: 0 });
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <span className="toolbar-spacer text-xs muted mono">共 {usersTotal} 位用户</span>
      </div>

      <ErrorBanner message={usersError} onRetry={() => void loadUsers()} />

      <section className="card">
        {usersLoading && !users.length ? (
          <div className="empty-block"><Spinner label="正在加载用户列表…" /></div>
        ) : !users.length ? (
          <EmptyState
            icon={<Users size={20} />}
            title="未找到匹配的用户"
            subtitle={usersQuery || usersStatus ? "尝试清空搜索词或切换状态筛选。" : "尚无注册用户。"}
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>用户</th>
                    <th>HJM 号</th>
                    <th>角色</th>
                    <th>状态</th>
                    <th>注册时间</th>
                    <th className="align-right">治理操作</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((item) => {
                    const isSelf = item.id === currentUser.id;
                    const busy = mutatingId === item.id;
                    const editingVanity = vanityTargetId === item.id;
                    return (
                      <Fragment key={item.id}>
                        <tr>
                          <td>
                            <div className="entity-cell">
                              <span className="avatar" data-tone={avatarTone(item.id)} aria-hidden="true">
                                {initials(item.display_name)}
                              </span>
                              <div className="entity-copy">
                                <strong className="truncate">
                                  {item.display_name}
                                  {isSelf && <span className="badge neutral ml-2">当前账号</span>}
                                </strong>
                                <span className="truncate">{item.email}</span>
                              </div>
                            </div>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="chatno-pill"
                              title="点击复制 HJM 号"
                              onClick={() => void copyChatNo(item.chat_no)}
                            >
                              <span>{item.chat_no}</span>
                              {copiedChatNo === item.chat_no
                                ? <Check size={11} className="success" aria-hidden="true" />
                                : <Copy size={11} className="muted" aria-hidden="true" />}
                            </button>
                          </td>
                          <td>
                            <span className={item.role === "owner" ? "badge warning" : "badge neutral"}>
                              {roleLabels[item.role]}
                            </span>
                          </td>
                          <td>
                            <span className={item.status === "active" ? "badge success" : "badge danger"}>
                              <i className="status-dot" data-tone={item.status === "active" ? "success" : "danger"} />
                              {item.status === "active" ? "正常" : "已封禁"}
                            </span>
                          </td>
                          <td><time dateTime={item.created_at}>{formatDateTime(item.created_at)}</time></td>
                          <td className="align-right">
                            <div className="row-actions">
                              <button
                                type="button"
                                className="link-btn"
                                disabled={busy}
                                onClick={() => {
                                  setVanityTargetId(editingVanity ? null : item.id);
                                  setVanityInput(item.chat_no);
                                }}
                              >
                                {editingVanity ? "收起" : "分配靓号"}
                              </button>
                              {!isSelf && (
                                <ConfirmButton
                                  label={item.status === "active" ? "封禁" : "解封"}
                                  danger={item.status === "active"}
                                  busy={busy}
                                  onConfirm={() => handleStatusToggle(item)}
                                />
                              )}
                            </div>
                          </td>
                        </tr>
                        {editingVanity && (
                          <tr className="subrow">
                            <td colSpan={6}>
                              <form className="vanity-form" onSubmit={(e) => void handleAssignChatNo(e, item.id)}>
                                <span className="vanity-hint">为 <strong>{item.display_name}</strong> 分配新 HJM 号：</span>
                                <input
                                  className="input"
                                  value={vanityInput}
                                  pattern="^[1-9][0-9]{4,11}$"
                                  title="5–12 位非零开头数字"
                                  aria-label="分配 HJM 号"
                                  placeholder="例如 888888"
                                  required
                                  disabled={busy}
                                  onChange={(e) => setVanityInput(e.target.value)}
                                />
                                <button type="submit" className="btn small primary" disabled={busy || !vanityInput.trim()}>
                                  {busy ? "分配中…" : "确认分配"}
                                </button>
                                <button type="button" className="btn small" disabled={busy} onClick={() => setVanityTargetId(null)}>
                                  取消
                                </button>
                              </form>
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
              offset={usersOffset}
              limit={usersLimit}
              total={usersTotal}
              loading={usersLoading}
              onChange={(next) => void loadUsers({ offset: next })}
            />
          </>
        )}
      </section>
    </>
  );
}
