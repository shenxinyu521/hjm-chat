import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  Bell, BellOff, Camera, ChevronRight, Crown, EyeOff, LogOut, MoreHorizontal, Pencil, Pin, PinOff,
  Shield, ShieldCheck, ShieldOff, Trash2, UserRoundMinus, UserRoundPlus, X,
} from "lucide-react";
import type { Actor, Conversation, ConversationMember } from "@hjm/protocol";
import { api } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { isMuted, isPinned } from "../../stores/timeline";
import { useUIStore } from "../../stores/uiStore";
import { ActorPicker } from "../ActorPicker";
import { Avatar, ErrorLine, Icon, IconButton, IdPill, Spinner, useAction } from "../common";
import { actorKey, canAdmin, useDirectory, type Directory } from "../directory";

function Member({
  member, group, manage, isOwner, disbanded, directory,
}: {
  member: ConversationMember;
  group: boolean;
  manage: boolean;
  isOwner: boolean;
  disbanded: boolean;
  directory: Directory;
}) {
  const person = directory.member(member);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"remove" | "transfer" | null>(null);
  const action = useAction();
  const change = useChatStore((s) => s.changePolicy);
  const remove = useChatStore((s) => s.removeMember);
  const updateMemberRole = useChatStore((s) => s.updateMemberRole);
  const transferOwner = useChatStore((s) => s.transferOwner);
  const full = member.agent_context_policy === "full_channel";
  const self = member.actor_kind === "human" && person.id === directory.me;
  const commands = person.agent?.capabilities.commands;
  const sub = person.kind === "agent"
    ? (person.handle ? "@" + person.handle : "")
    : (person.chatNo ? "HJM " + person.chatNo : "");
  const canOwnerManage = !disbanded && isOwner && !self && member.actor_kind === "human" && member.role !== "owner";
  const canRemove = !disbanded && manage && !self && member.role !== "owner";

  useEffect(() => {
    if (!menuOpen) return;
    function close() { setMenuOpen(false); }
    function onKey(event: KeyboardEvent) { if (event.key === "Escape") setMenuOpen(false); }
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  return (
    <div className="member">
      <div className="person-row">
        <Avatar person={person} size="small" />
        <div className="person-label">
          <strong>{person.name}{self && "（我）"}</strong>
          {sub && <span>{sub}</span>}
        </div>
        {group && member.role !== "member" && (
          <span className="meta secondary">{member.role === "owner" ? "群主" : "管理员"}</span>
        )}
        {(canOwnerManage || canRemove) && (
          <div className="member-menu-anchor">
            <IconButton icon={MoreHorizontal} size={15} label={"管理 " + person.name}
              aria-expanded={menuOpen} onClick={(e) => { e.stopPropagation(); setMenuOpen((o) => !o); }} />
            {menuOpen && (
              <div className="context-menu" role="menu" aria-label={"管理 " + person.name}
                onClick={(e) => e.stopPropagation()}>
                {canOwnerManage && (
                  <button type="button" role="menuitem" disabled={action.busy} onClick={() => {
                    setMenuOpen(false);
                    void action.run(() =>
                      updateMemberRole(member.conversation_id, person.id, member.role === "admin" ? "member" : "admin"));
                  }}>
                    <Icon icon={member.role === "admin" ? ShieldOff : Shield} size={14} />
                    <span>{member.role === "admin" ? "取消管理员" : "设为管理员"}</span>
                  </button>
                )}
                {canOwnerManage && (
                  <button type="button" role="menuitem" disabled={action.busy} onClick={() => {
                    setMenuOpen(false);
                    setConfirmMode("transfer");
                  }}>
                    <Icon icon={Crown} size={14} />
                    <span>转让群主</span>
                  </button>
                )}
                {canOwnerManage && canRemove && <div className="menu-divider" />}
                {canRemove && (
                  <button type="button" role="menuitem" className="danger" onClick={() => {
                    setMenuOpen(false);
                    setConfirmMode("remove");
                  }}>
                    <Icon icon={UserRoundMinus} size={14} />
                    <span>移出群聊</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {person.kind === "agent" && group && (
        <button type="button" role="switch" aria-checked={full} aria-label={person.name + " 全频道授权"}
          title={full ? "full_channel" : "mention_only"} className="policy-toggle"
          disabled={!manage || disbanded || action.busy} onClick={() => action.run(() =>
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
      {confirmMode === "remove" && <div className="actions confirm">
        <button className="link danger" disabled={action.busy}
          onClick={() => action.run(() => remove(member.conversation_id, member))}>确认移除</button>
        <button className="link secondary" onClick={() => setConfirmMode(null)}>取消</button>
      </div>}
      {confirmMode === "transfer" && <div className="actions confirm">
        <button className="link danger" disabled={action.busy}
          onClick={() => action.run(async () => {
            await transferOwner(member.conversation_id, person.id);
            setConfirmMode(null);
          })}>确认转让群主</button>
        <button className="link secondary" onClick={() => setConfirmMode(null)}>取消</button>
      </div>}
      <ErrorLine>{action.error}</ErrorLine>
    </div>
  );
}

export function InspectorPane({ conversation }: { conversation: Conversation }) {
  const directory = useDirectory();
  const [inviting, setInviting] = useState(false);
  const [editingGroup, setEditingGroup] = useState(false);
  const [titleDraft, setTitleDraft] = useState(conversation.title);
  const [announcementDraft, setAnnouncementDraft] = useState(conversation.announcement ?? "");
  const [confirmExit, setConfirmExit] = useState<"leave" | "disband" | null>(null);
  const [selected, setSelected] = useState<Actor[]>([]);
  const avatarInput = useRef<HTMLInputElement>(null);

  const action = useAction();
  const prefAction = useAction();
  const groupAction = useAction();
  const add = useChatStore((s) => s.addMembers);
  const updateConversation = useChatStore((s) => s.updateConversation);
  const updatePreferences = useChatStore((s) => s.updatePreferences);
  const leaveGroup = useChatStore((s) => s.leaveGroup);
  const disbandGroup = useChatStore((s) => s.disbandGroup);
  const toggle = useUIStore((s) => s.toggleInspector);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);

  const members = conversation.members ?? [];
  const humans = members.filter((m) => m.actor_kind === "human");
  const agents = members.filter((m) => m.actor_kind === "agent");
  const group = conversation.kind === "group";
  const myRole = humans.find((m) => m.actor_id === directory.me)?.role ?? "";
  const isOwner = group && myRole === "owner";
  const manage = group && canAdmin(myRole);
  const disbanded = Boolean(conversation.disbanded_at);
  const profile = directory.room(conversation);
  const pinned = isPinned(conversation, directory.me);
  const muted = isMuted(conversation, directory.me);

  function invite() {
    void action.run(async () => {
      await add(conversation.id, selected);
      setSelected([]);
      setInviting(false);
    });
  }

  function startEditGroup() {
    setTitleDraft(conversation.title);
    setAnnouncementDraft(conversation.announcement ?? "");
    groupAction.clear();
    setEditingGroup(true);
  }

  function saveGroup(event: FormEvent) {
    event.preventDefault();
    const trimmed = titleDraft.trim();
    if (!trimmed) return;
    void groupAction.run(async () => {
      await updateConversation(conversation.id, {
        title: trimmed,
        announcement: announcementDraft.trim(),
      });
      setEditingGroup(false);
    });
  }

  function onGroupAvatarChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void groupAction.run(async () => {
      const uploaded = await api.uploadAttachment({
        file, filename: file.name || "avatar.png", kind: "avatar", conversationId: conversation.id,
      });
      await updateConversation(conversation.id, { avatar_url: uploaded.url });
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
          <div className="avatar-upload-wrap">
            <Avatar person={profile} size="large" />
            {manage && !disbanded && <>
              <input ref={avatarInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
                onChange={onGroupAvatarChange} />
              <button type="button" className="avatar-edit-btn" aria-label="更换群头像"
                disabled={groupAction.busy} onClick={() => avatarInput.current?.click()}>
                <Icon icon={Camera} size={13} />
              </button>
            </>}
          </div>
          <h3>{profile.name}</h3>
          {profile.remark && profile.realName && profile.realName !== profile.remark && (
            <p className="muted">昵称：{profile.realName}</p>
          )}
          <div className="summary-pills">
            {group && profile.groupNo && <IdPill label="群号" value={profile.groupNo} />}
            {!group && profile.kind === "human" && profile.chatNo && <IdPill label="HJM 号" value={profile.chatNo} />}
            {!group && profile.kind === "agent" && profile.handle && <IdPill label="Handle" value={"@" + profile.handle} />}
          </div>
          {disbanded && <p className="danger">该群聊已解散</p>}
          {profile.bio && <p>{profile.bio}</p>}
          {profile.agent?.description && <p>{profile.agent.description}</p>}
        </section>

        <section>
          <div className="pref-grid">
            <button type="button" className="pref-btn" aria-pressed={pinned} disabled={prefAction.busy}
              onClick={() => prefAction.run(() => updatePreferences(conversation.id, { is_pinned: !pinned }))}>
              <Icon icon={pinned ? PinOff : Pin} size={14} />
              <span>{pinned ? "取消置顶" : "置顶"}</span>
            </button>
            <button type="button" className="pref-btn" aria-pressed={muted} disabled={prefAction.busy}
              onClick={() => prefAction.run(() => updatePreferences(conversation.id, { is_muted: !muted }))}>
              <Icon icon={muted ? Bell : BellOff} size={14} />
              <span>{muted ? "取消静音" : "免打扰"}</span>
            </button>
            <button type="button" className="pref-btn" disabled={prefAction.busy}
              onClick={() => prefAction.run(() => updatePreferences(conversation.id, { hide: true }))}>
              <Icon icon={EyeOff} size={14} />
              <span>隐藏</span>
            </button>
          </div>
          <ErrorLine>{prefAction.error}</ErrorLine>
        </section>

        {group && (
          <section className="group-info-section">
            <div className="split">
              <h3 className="section-label">群公告</h3>
              {manage && !disbanded && !editingGroup && (
                <button type="button" className="link meta" onClick={startEditGroup}>
                  <Icon icon={Pencil} size={12} />编辑群资料
                </button>
              )}
            </div>
            {editingGroup ? (
              <form className="form-stack group-edit-form" onSubmit={saveGroup}>
                <fieldset disabled={groupAction.busy} className="form-stack">
                  <label>群聊名称
                    <input value={titleDraft} maxLength={100} required onChange={(e) => setTitleDraft(e.target.value)} />
                  </label>
                  <label>群公告
                    <textarea value={announcementDraft} rows={3} maxLength={1000} placeholder="输入群公告内容（可留空）"
                      onChange={(e) => setAnnouncementDraft(e.target.value)} />
                  </label>
                  <ErrorLine>{groupAction.error}</ErrorLine>
                  <div className="actions">
                    <button type="submit" className="button small primary" disabled={!titleDraft.trim()}>
                      {groupAction.busy ? "保存中…" : "保存"}
                    </button>
                    <button type="button" className="button small" onClick={() => setEditingGroup(false)}>取消</button>
                  </div>
                </fieldset>
              </form>
            ) : (
              <>
                <p className="announcement-card">{conversation.announcement?.trim() || "暂无群公告"}</p>
                <ErrorLine>{groupAction.error}</ErrorLine>
              </>
            )}
          </section>
        )}

        {(conversation.kind === "agent_dm" || (group && (agents.length > 0 || agentsEnabled))) && (
          <section className="context-policy">
            <h3><Icon icon={ShieldCheck} size={15} />上下文授权</h3>
            <p>{group
              ? "默认仅在被 @ 时向 Agent 发送消息和最近 12 条上下文。开启全频道后，每条新消息都会转发。"
              : "单聊消息会直接转发给此 Agent，并附带最近 12 条上下文。"}</p>
          </section>
        )}

        {manage && !disbanded && <section>
          <button className="invite-toggle" aria-expanded={inviting} onClick={() => setInviting(!inviting)}>
            <Icon icon={UserRoundPlus} />{agentsEnabled ? "邀请好友或 Agent" : "邀请好友"}<Icon icon={ChevronRight} size={14} />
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
            {agents.map((m) => (
              <Member key={actorKey(m)} member={m} group={group} manage={manage} isOwner={isOwner}
                disbanded={disbanded} directory={directory} />
            ))}
          </section>
        )}

        <section>
          <h3 className="section-label">成员 · {humans.length}</h3>
          {humans.map((m) => (
            <Member key={actorKey(m)} member={m} group={group} manage={manage} isOwner={isOwner}
              disbanded={disbanded} directory={directory} />
          ))}
          {!humans.length && <p className="meta secondary">暂无成员资料</p>}
        </section>

        {group && (
          <section className="group-danger-zone">
            <ErrorLine>{groupAction.error}</ErrorLine>
            {confirmExit === "leave" ? (
              <div className="danger-confirm">
                <p>确认退出该群聊？</p>
                <div className="actions">
                  <button type="button" className="button small danger" disabled={groupAction.busy}
                    onClick={() => groupAction.run(() => leaveGroup(conversation.id))}>确认退出</button>
                  <button type="button" className="button small" onClick={() => setConfirmExit(null)}>取消</button>
                </div>
              </div>
            ) : confirmExit === "disband" ? (
              <div className="danger-confirm">
                <p>解散后所有成员将无法再发送消息，确认解散？</p>
                <div className="actions">
                  <button type="button" className="button small danger" disabled={groupAction.busy}
                    onClick={() => groupAction.run(async () => {
                      await disbandGroup(conversation.id);
                      setConfirmExit(null);
                    })}>确认解散</button>
                  <button type="button" className="button small" onClick={() => setConfirmExit(null)}>取消</button>
                </div>
              </div>
            ) : (
              <div className="danger-actions">
                {(!isOwner || humans.length <= 1) && (
                  <button type="button" className="button small danger" onClick={() => setConfirmExit("leave")}>
                    <Icon icon={LogOut} size={14} />退出群聊
                  </button>
                )}
                {isOwner && !disbanded && (
                  <button type="button" className="button small danger" onClick={() => setConfirmExit("disband")}>
                    <Icon icon={Trash2} size={14} />解散群聊
                  </button>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
