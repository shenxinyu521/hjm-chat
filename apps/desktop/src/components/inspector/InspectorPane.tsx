import { useState } from "react";
import { ChevronRight, ShieldCheck, UserRoundMinus, UserRoundPlus, X } from "lucide-react";
import type { Actor, Conversation, ConversationMember } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { ActorPicker } from "../ActorPicker";
import { Avatar, ErrorLine, Icon, IconButton, Spinner, useAction } from "../common";
import { actorKey, canAdmin, useDirectory, type Directory } from "../directory";

function Member({ member, group, manage, directory }: {
  member: ConversationMember; group: boolean; manage: boolean; directory: Directory;
}) {
  const person = directory.member(member);
  const [removing, setRemoving] = useState(false);
  const action = useAction();
  const change = useChatStore((s) => s.changePolicy);
  const remove = useChatStore((s) => s.removeMember);
  const full = member.agent_context_policy === "full_channel";
  const self = member.actor_kind === "human" && person.id === directory.me;
  const commands = person.agent?.capabilities.commands;
  return (
    <div className="member">
      <div className="person-row">
        <Avatar person={person} size="small" />
        <div className="person-label">
          <strong>{person.name}{self && "（我）"}</strong>
          {person.handle && <span>@{person.handle}</span>}
        </div>
        {group && member.role !== "member" && <span className="meta secondary">{member.role === "owner" ? "群主" : "管理员"}</span>}
        {manage && !self && member.role !== "owner" && (
          <IconButton icon={UserRoundMinus} size={15} label={"移除 " + person.name} onClick={() => setRemoving(!removing)} />
        )}
      </div>
      {person.kind === "agent" && group && (
        <button type="button" role="switch" aria-checked={full} aria-label={person.name + " 全频道授权"}
          title={full ? "full_channel" : "mention_only"} className="policy-toggle"
          disabled={!manage || action.busy} onClick={() => action.run(() =>
            change(member.conversation_id, person.id, full ? "mention_only" : "full_channel"))}>
          <span>{full ? "全频道" : "仅被提及时"}</span>
          {action.busy && <Spinner label="" />}
          <span className="switch" />
        </button>
      )}
      {!!commands?.length && (
        <details className="commands">
          <summary><Icon icon={ChevronRight} size={13} />可用指令 · {commands.length}</summary>
          {commands.map((command) => <div key={command.name}>
            <code>/{command.name.replace(/^\//, "")}</code>
            <span>{command.description}</span>
          </div>)}
        </details>
      )}
      {removing && <div className="actions confirm">
        <button className="link danger" disabled={action.busy}
          onClick={() => action.run(() => remove(member.conversation_id, member))}>确认移除</button>
        <button className="link secondary" onClick={() => setRemoving(false)}>取消</button>
      </div>}
      <ErrorLine>{action.error}</ErrorLine>
    </div>
  );
}

export function InspectorPane({ conversation }: { conversation: Conversation }) {
  const directory = useDirectory();
  const [inviting, setInviting] = useState(false);
  const [selected, setSelected] = useState<Actor[]>([]);
  const action = useAction();
  const add = useChatStore((s) => s.addMembers);
  const toggle = useUIStore((s) => s.toggleInspector);
  const members = conversation.members ?? [];
  const humans = members.filter((m) => m.actor_kind === "human");
  const agents = members.filter((m) => m.actor_kind === "agent");
  const group = conversation.kind === "group";
  const manage = group && canAdmin(humans.find((m) => m.actor_id === directory.me)?.role ?? "");
  const profile = directory.room(conversation);

  function invite() {
    void action.run(async () => {
      await add(conversation.id, selected);
      setSelected([]);
      setInviting(false);
    });
  }

  return (
    <aside id="inspector" aria-label="详情面板">
      <header className="titlebar" data-tauri-drag-region>
        <h2 data-tauri-drag-region>会话详情</h2>
        <IconButton icon={X} label="关闭详情" onClick={toggle} />
      </header>
      <div className="pane-scroll">
        <section className="room-summary">
          <Avatar person={profile} size="large" />
          <h3>{profile.name}</h3>
          <p>{group ? members.length + " 位成员" : profile.handle && "@" + profile.handle}</p>
          {profile.agent?.description && <p>{profile.agent.description}</p>}
        </section>
        {conversation.kind !== "dm" && (
          <section className="context-policy">
            <h3><Icon icon={ShieldCheck} size={15} />上下文授权</h3>
            <p>{group
              ? "默认仅在被 @ 时向 Agent 发送消息和最近 12 条上下文。开启全频道后，每条新消息都会转发。"
              : "单聊消息会直接转发给此 Agent，并附带最近 12 条上下文。"}</p>
          </section>
        )}
        {manage && <section>
          <button className="invite-toggle" aria-expanded={inviting} onClick={() => setInviting(!inviting)}>
            <Icon icon={UserRoundPlus} />邀请好友或 Agent<Icon icon={ChevronRight} size={14} />
          </button>
          {inviting && <fieldset disabled={action.busy} className="invite-picker">
            <ActorPicker exclude={members} selected={selected} change={setSelected} />
            <ErrorLine>{action.error}</ErrorLine>
            <button className="button primary" disabled={!selected.length} onClick={invite}>
              {action.busy ? "邀请中…" : "添加成员" + (selected.length ? " · " + selected.length : "")}
            </button>
          </fieldset>}
        </section>}
        {conversation.kind !== "dm" && !!agents.length && (
          <section>
            <h3 className="section-label">Agent · {agents.length}</h3>
            {agents.map((m) => <Member key={actorKey(m)} member={m} group={group} manage={manage} directory={directory} />)}
          </section>
        )}
        <section>
          <h3 className="section-label">成员 · {humans.length}</h3>
          {humans.map((m) => <Member key={actorKey(m)} member={m} group={group} manage={manage} directory={directory} />)}
          {!humans.length && <p className="meta secondary">暂无成员资料</p>}
        </section>
      </div>
    </aside>
  );
}
