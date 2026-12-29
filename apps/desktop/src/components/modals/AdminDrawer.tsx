import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Plus, RefreshCw } from "lucide-react";
import type { AdminOverviewResponse, RegistrationMode, User } from "@hjm/protocol";
import { errorText } from "../../api/httpClient";
import { api, useAuthStore } from "../../stores/authStore";
import { useSocialStore } from "../../stores/socialStore";
import { CopyButton, ErrorLine, Icon, IconButton, Spinner, useAction } from "../common";
import { canAdmin, timeLabel } from "../directory";
import { Modal } from "./Modal";

const pageSize = 20;
const tabs = ["邀请码", "用户", "Agent", "审计日志"] as const;
type Tab = typeof tabs[number];
const modes = { open: "开放注册", invite_only: "仅限邀请" } as const;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function compactId(id?: string | null) {
  if (!id) return "";
  return uuidPattern.test(id) ? id.slice(0, 8) : id;
}

function Overview({ data }: { data: AdminOverviewResponse }) {
  return (
    <dl className="metrics">
      <div><dt>用户数</dt><dd>{data.user_count}</dd></div>
      <div><dt>在线连接</dt><dd>{data.online_connections}</dd></div>
      <div><dt>在线 Agent</dt><dd>{data.online_agents}</dd></div>
      <div><dt>今日消息</dt><dd>{data.messages_today}</dd></div>
    </dl>
  );
}

function fetchPage(tab: Tab, offset: number, signal: AbortSignal) {
  const query = { limit: pageSize, offset };
  switch (tab) {
    case "邀请码": return api.request("adminListInvites", { query, signal });
    case "用户": return api.request("adminListUsers", { query, signal });
    case "Agent": return api.request("adminListAgents", { query, signal });
    case "审计日志": return api.request("adminListAuditLogs", { query, signal });
  }
}

type Page = Awaited<ReturnType<typeof fetchPage>>;

function Records({ tab, user, refresh, created }: {
  tab: Tab; user: User; refresh(): void; created: string;
}) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  const [vanityTarget, setVanityTarget] = useState<string | null>(null);
  const [vanityNo, setVanityNo] = useState("");
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    void fetchPage(tab, offset, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((reason) => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [tab, offset]);

  function navigate(next: number) {
    setPage(null);
    setConfirm("");
    setVanityTarget(null);
    setOffset(next);
    action.clear();
  }

  function mutate(id: string, label: string, request: () => Promise<unknown>) {
    return confirm === id ? (
      <div className="actions">
        <button className="link danger" onClick={() => action.run(async () => {
          await request();
          refresh();
        })}>确认{label}</button>
        <button className="link secondary" onClick={() => setConfirm("")}>取消</button>
      </div>
    ) : <button className="link" onClick={() => setConfirm(id)}>{label}</button>;
  }

  return (
    <fieldset className="records" disabled={action.busy}>
      <ErrorLine retry={refresh}>{error}</ErrorLine>
      <ErrorLine>{action.error}</ErrorLine>
      {(!page && !error || action.busy) && <Spinner />}
      {page && !page.total && <div className="quiet-state">暂无记录</div>}
      {page && "invites" in page && page.invites.map((invite) => (
        <div className="record-row" key={invite.code}>
          <div className="person-label">
            <strong><code>{invite.code}</code>{created === invite.code && <span className="badge success">新生成</span>}</strong>
            <span>已用 {invite.used_count} / {invite.max_uses} · {invite.expires_at ? timeLabel(invite.expires_at, true) + " 到期" : "长期有效"}</span>
          </div>
          <CopyButton text={invite.code} />
        </div>
      ))}
      {page && "users" in page && page.users.map((item) => (
        <div className="admin-user-entry" key={item.id}>
          <div className="record-row">
            <div className="person-label">
              <strong>
                {item.display_name}
                <code className="admin-chatno">HJM {item.chat_no}</code>
              </strong>
              <span>{item.email} · {item.role}</span>
            </div>
            <span className={item.status === "active" ? "secondary" : "danger"}>{item.status === "active" ? "正常" : "已封禁"}</span>
            <button type="button" className="link" onClick={() => {
              setVanityTarget(vanityTarget === item.id ? null : item.id);
              setVanityNo(item.chat_no);
              action.clear();
            }}>分配靓号</button>
            {item.id !== user.id && mutate(item.id, item.status === "active" ? "封禁" : "解封", () =>
              api.request("updateUserStatus", { path: { id: item.id }, body: { status: item.status === "active" ? "suspended" : "active" } }))}
          </div>
          {vanityTarget === item.id && (
            <form className="inline-subform" onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                const res = await api.request("assignUserChatNo", {
                  path: { id: item.id },
                  body: { chat_no: vanityNo.trim() },
                });
                if (res.user.id === user.id) useAuthStore.getState().updateUser(res.user);
                setVanityTarget(null);
                refresh();
              });
            }}>
              <input value={vanityNo} pattern="^[1-9][0-9]{4,11}$" title="5–12 位非零开头数字"
                placeholder="输入 5–12 位数字（如 888888）" aria-label="分配 HJM 号" required
                onChange={(e) => setVanityNo(e.target.value)} />
              <button type="submit" className="button small primary">确认分配</button>
              <button type="button" className="button small" onClick={() => setVanityTarget(null)}>取消</button>
            </form>
          )}
        </div>
      ))}
      {page && "agents" in page && page.agents.map((agent) => (
        <div className="record-row" key={agent.id}>
          <div className="person-label">
            <strong>{agent.display_name} · @{agent.handle}</strong>
            <span>{agent.token_prefix}… · {agent.mode}</span>
          </div>
          <span className="secondary">{{ active: "正常", disabled: "已停用", revoked: "已吊销" }[agent.status]}</span>
          {agent.status !== "revoked" && mutate(agent.id, "吊销", async () => {
            const result = await api.request("revokeAgent", { path: { id: agent.id } });
            useSocialStore.getState().saveAgent(result.agent);
          })}
        </div>
      ))}
      {page && "logs" in page && !!page.total && (
        <table>
          <thead><tr><th>时间</th><th>操作</th><th>操作者</th><th>目标</th></tr></thead>
          <tbody>
            {page.logs.map((log) => (
              <tr key={log.id}>
                <td><time dateTime={log.created_at}>{timeLabel(log.created_at, true)}</time></td>
                <td><code>{log.action}</code></td>
                <td title={log.actor_id ?? ""}>{log.actor_kind} {compactId(log.actor_id)}</td>
                <td title={log.target_id}>{log.target_type} {compactId(log.target_id)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {page && page.total > pageSize && (
        <div className="pager">
          <IconButton icon={ChevronLeft} label="上一页" disabled={!offset} onClick={() => navigate(offset - pageSize)} />
          <span>{offset + 1}–{Math.min(offset + pageSize, page.total)} / {page.total}</span>
          <IconButton icon={ChevronRight} label="下一页" disabled={offset + pageSize >= page.total}
            onClick={() => navigate(offset + pageSize)} />
        </div>
      )}
    </fieldset>
  );
}

export function AdminDrawer({ user }: { user: User }) {
  const [tab, setTab] = useState<Tab>("邀请码");
  const [revision, setRevision] = useState(0);
  const [overview, setOverview] = useState<AdminOverviewResponse>();
  const [mode, setMode] = useState<RegistrationMode>();
  const [error, setError] = useState("");
  const [created, setCreated] = useState("");
  const action = useAction();
  const allowed = canAdmin(user.role);
  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void Promise.all([api.request("adminOverview", { signal }), api.request("getSettings", { signal })])
      .then(([stats, { settings }]) => {
        if (!signal.aborted) {
          setOverview(stats);
          setMode(settings.registration_mode.mode);
        }
      }).catch((reason) => {
        if (!signal.aborted) setError(errorText(reason));
      });
    return () => controller.abort();
  }, [revision, allowed]);

  function refresh() {
    setError("");
    setRevision((v) => v + 1);
  }

  if (!allowed) return null;
  return (
    <Modal title="治理后台" variant="drawer">
      <div className="modal-scroll">
        <ErrorLine retry={refresh}>{error}</ErrorLine>
        <ErrorLine>{action.error}</ErrorLine>
        {!overview && !error && <Spinner />}
        {overview && <Overview data={overview} />}
        {mode && <fieldset className="split registration-mode" disabled={action.busy}>
          <h3>注册模式</h3>
          <div className="tabs">
            {(["open", "invite_only"] as const).map((item) => (
              <button key={item} aria-pressed={mode === item} disabled={mode === item} onClick={() => action.run(async () => {
                const result = await api.request("updateSettings", { body: { registration_mode: { mode: item } } });
                setMode(result.settings.registration_mode.mode);
                refresh();
              })}>{modes[item]}</button>
            ))}
          </div>
        </fieldset>}
        <div className="split">
          <div className="tabs">
            {tabs.map((item) => <button key={item} aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}
          </div>
          <IconButton icon={RefreshCw} label="刷新治理数据" onClick={refresh} />
        </div>
        {tab === "邀请码" && <form className="invite-form" onSubmit={(e) => {
          e.preventDefault();
          const max_uses = Number(new FormData(e.currentTarget).get("uses"));
          void action.run(async () => {
            const { invite } = await api.request("createInvite", { body: { max_uses } });
            setCreated(invite.code);
            refresh();
          });
        }}>
          <label>使用上限<input type="number" name="uses" defaultValue={1} min={1} max={2147483647} required /></label>
          <button className="button primary small" type="submit" disabled={action.busy}>
            <Icon icon={Plus} size={15} />生成邀请码
          </button>
        </form>}
        <Records key={tab + revision} tab={tab} user={user} refresh={refresh} created={created} />
      </div>
    </Modal>
  );
}
