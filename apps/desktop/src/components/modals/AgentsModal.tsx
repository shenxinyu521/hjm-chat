import { useEffect, useState } from "react";
import { ChevronLeft, KeyRound, MessageCircle, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { Agent, User } from "@hjm/protocol";
import { api } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { useSocialStore } from "../../stores/socialStore";
import { Avatar, CopyButton, ErrorLine, Icon, IconButton, Spinner, useAction } from "../common";
import { useDirectory } from "../directory";
import { enterRoom, inDialog } from "./actions";
import { Modal } from "./Modal";

function AgentForm({ agent, back }: { agent?: Agent; back(): void }) {
  const social = useSocialStore();
  const action = useAction();
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const field = (name: string) => String(form.get(name) ?? "").trim();
      const fields = { display_name: field("name"), description: field("description") };
      void action.run(async () => {
        await inDialog(() => agent
          ? social.updateAgent(agent.id, fields)
          : social.createAgent({ ...fields, handle: field("handle"), mode: "reverse_ws" }));
        back();
      });
    }}>
      <fieldset className="form-stack" disabled={action.busy}>
        <button type="button" className="back" onClick={back}><Icon icon={ChevronLeft} />返回列表</button>
        <label>显示名称<input required name="name" placeholder="例如，运维助手" defaultValue={agent?.display_name} /></label>
        {!agent && <label>唯一标识
          <input required name="handle" placeholder="ops-agent" pattern="[a-z0-9\-]+"
            title="仅限小写英文字母、数字和连字符" autoCapitalize="none" />
          <span className="meta secondary">用小写字母、数字和连字符命名，用于群内 @ 提及。</span>
        </label>}
        <label>描述<textarea name="description" placeholder="这个 Agent 可以做什么？" rows={3}
          defaultValue={agent?.description} /></label>
        <ErrorLine>{action.error}</ErrorLine>
        <button type="submit" className="button primary">
          {action.busy ? <Spinner label="保存中…" /> : agent ? "保存修改" : "创建并生成 Token"}
        </button>
      </fieldset>
    </form>
  );
}

export function AgentsModal({ user }: { user: User }) {
  const social = useSocialStore();
  const { loadAgents, secret } = social;
  const directory = useDirectory();
  const action = useAction();
  const [form, setForm] = useState<"new" | Agent | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; kind: "rotate" | "delete" } | null>(null);
  const [mine, setMine] = useState(true);
  const agents = social.agents.filter((a) => mine ? a.owner_user_id === user.id
    : a.owner_user_id !== user.id && a.status === "active");
  useEffect(() => { void loadAgents(); }, [loadAgents]);

  function confirmAction() {
    if (!confirm) return;
    const { id, kind } = confirm;
    void action.run(async () => {
      if (kind === "rotate") await inDialog(() => social.rotateToken(id));
      else {
        await inDialog(() => social.deleteAgent(id));
        void useChatStore.getState().loadConversations();
      }
      setConfirm(null);
    });
  }

  function changeTab(owned: boolean) {
    action.clear();
    setConfirm(null);
    setMine(owned);
  }

  return (
    <Modal title={secret ? "保存 Agent Token" : form ? form === "new" ? "创建 Agent" : "编辑 Agent" : "Agent 中心"}>
      <div className="modal-scroll">
        {secret ? (
          <section className="token-notice">
            <h3><Icon icon={KeyRound} />@{secret.agent.handle} 的一次性 Token</h3>
            <p>请立即复制并安全保存。关闭后不会再次显示，遗失后需要轮换 Token。</p>
            <code>{secret.token}</code>
            <div className="actions">
              <CopyButton text={secret.token} label="复制 Token" />
              <button className="button primary" onClick={social.clearSecret}>我已保存</button>
            </div>
          </section>
        ) : form ? <AgentForm agent={form === "new" ? undefined : form} back={() => setForm(null)} /> : (
          <fieldset disabled={action.busy}>
            <div className="split">
              <div className="tabs">
                <button aria-pressed={mine} onClick={() => changeTab(true)}>我的 Agent</button>
                <button aria-pressed={!mine} onClick={() => changeTab(false)}>发现</button>
              </div>
              <button className="button primary small" onClick={() => { changeTab(true); setForm("new"); }}>
                <Icon icon={Plus} size={15} />创建 Agent
              </button>
            </div>
            <ErrorLine retry={loadAgents}>{social.agentError}</ErrorLine>
            <ErrorLine>{action.error}</ErrorLine>
            {action.busy && <Spinner label="处理中…" />}
            {!agents.length && <div className="quiet-state">{social.loadingAgents ? <Spinner />
              : mine ? "还没有 Agent，创建后可使用 Token 接入。" : "暂无其他可用的 Agent"}</div>}
            {agents.map((agent) => {
              const person = directory.profile("agent", agent.id);
              const active = agent.status === "active";
              const revoked = agent.status === "revoked";
              return (
                <section key={agent.id} className="agent-entry">
                  <div className="person-row">
                    <Avatar person={person} />
                    <div className="person-label">
                      <strong>{person.name}</strong>
                      <span>@{agent.handle} · {revoked ? "已吊销" : !active ? "已停用" : person.online ? "在线" : "离线"}</span>
                    </div>
                    {active && <button className="button small" onClick={() => action.run(() =>
                      enterRoom(() => api.request("createAgentDM", { body: { agent_id: agent.id } })))}>
                      <Icon icon={MessageCircle} size={14} />发消息
                    </button>}
                  </div>
                  {agent.description && <p>{agent.description}</p>}
                  {mine && <>
                    <div className="agent-controls">
                      <code title="Token 前缀">{agent.token_prefix}…</code>
                      {!revoked && <>
                        <IconButton icon={Pencil} label={"编辑 " + person.name} onClick={() => setForm(agent)} />
                        <button className="link" onClick={() => action.run(() => social.updateAgent(agent.id, {
                          status: active ? "disabled" : "active",
                        }))}>{active ? "停用" : "启用"}</button>
                        <button className="link" onClick={() => setConfirm({ id: agent.id, kind: "rotate" })}>
                          <Icon icon={RefreshCw} size={14} />轮换 Token
                        </button>
                      </>}
                      <IconButton icon={Trash2} label={"删除 " + person.name} className="danger"
                        onClick={() => setConfirm({ id: agent.id, kind: "delete" })} />
                    </div>
                    {confirm?.id === agent.id && <div className="confirm">
                      <p>{confirm.kind === "rotate" ? "原 Token 将立即失效，确认轮换？" : "删除后无法恢复，确认删除此 Agent？"}</p>
                      <div className="actions">
                        <button className="button small" onClick={() => setConfirm(null)}>取消</button>
                        <button className="button small danger" onClick={confirmAction}>
                          {confirm.kind === "rotate" ? "确认轮换" : "确认删除"}
                        </button>
                      </div>
                    </div>}
                  </>}
                </section>
              );
            })}
          </fieldset>
        )}
      </div>
    </Modal>
  );
}
