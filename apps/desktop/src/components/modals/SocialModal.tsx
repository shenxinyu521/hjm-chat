import { useEffect, useState } from "react";
import {
  Ban, Check, MessageCircle, Pencil, Search, ShieldOff, Trash2, UserRoundPlus,
} from "lucide-react";
import type { Actor, PublicUser, User } from "@hjm/protocol";
import { api } from "../../stores/authStore";
import { useSocialStore } from "../../stores/socialStore";
import { useUIStore } from "../../stores/uiStore";
import { ActorPicker } from "../ActorPicker";
import { Avatar, ErrorLine, Icon, Spinner, useAction } from "../common";
import { useDirectory, type Directory } from "../directory";
import { enterRoom } from "./actions";
import { Modal } from "./Modal";

const tabs = ["好友", "好友申请", "黑名单", "创建群聊"] as const;
type Tab = typeof tabs[number];

function Person({ person, directory }: { person: PublicUser; directory: Directory }) {
  const remark = person.remark?.trim();
  const title = remark || person.display_name;
  const sub = [
    remark && remark !== person.display_name ? `昵称 ${person.display_name}` : "",
    "HJM 号 " + person.chat_no,
    person.bio?.trim() || "",
  ].filter(Boolean).join(" · ");
  return (
    <>
      <Avatar person={{ ...directory.profile("human", person.id), name: title, avatar: person.avatar_url }} />
      <div className="person-label">
        <strong>{title}</strong>
        <span>{sub}</span>
      </div>
    </>
  );
}

function CreateGroup() {
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<Actor[]>([]);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  const action = useAction();
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      void action.run(() => enterRoom(() => api.request("createGroup", { body: { title: title.trim(), members } })));
    }}>
      <fieldset className="form-stack" disabled={action.busy}>
        <label>群聊名称
          <input required value={title} placeholder="输入群聊名称" maxLength={100} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <div>
          <h3 className="section-label">{agentsEnabled ? "选择好友或 Agent" : "选择好友"} · 已选 {members.length}</h3>
          <ActorPicker selected={members} change={setMembers} />
        </div>
        <p className="muted meta">创建后将自动为本群分配永久 8 位数字群号。</p>
        <ErrorLine>{action.error}</ErrorLine>
        <button type="submit" className="button primary" disabled={!members.length || !title.trim()}>
          {action.busy ? <Spinner label="正在创建…" /> : "创建群聊"}
        </button>
      </fieldset>
    </form>
  );
}

function BlockedList({ directory }: { directory: Directory }) {
  const blocked = useSocialStore((s) => s.blocked);
  const loading = useSocialStore((s) => s.loadingBlocked);
  const loadBlocked = useSocialStore((s) => s.loadBlocked);
  const unblockUser = useSocialStore((s) => s.unblockUser);
  const blockedError = useSocialStore((s) => s.blockedError);
  const action = useAction();

  useEffect(() => {
    void loadBlocked();
  }, [loadBlocked]);

  return (
    <fieldset disabled={action.busy}>
      <ErrorLine retry={loadBlocked}>{blockedError}</ErrorLine>
      <ErrorLine>{action.error}</ErrorLine>
      <div className="people-list">
        {loading && !blocked.length && <div className="quiet-state"><Spinner /></div>}
        {!loading && !blocked.length && !blockedError && <p className="quiet-state">黑名单为空</p>}
        {blocked.map((person) => (
          <div key={person.id} className="person-row">
            <Person person={person} directory={directory} />
            <button type="button" className="button small" onClick={() => action.run(() => unblockUser(person.id))}>
              <Icon icon={ShieldOff} size={13} />解除拉黑
            </button>
          </div>
        ))}
      </div>
    </fieldset>
  );
}

function Friends({ user, showRequests }: { user: User; showRequests: boolean }) {
  const [query, setQuery] = useState("");
  const [remarkId, setRemarkId] = useState<string | null>(null);
  const [remarkValue, setRemarkValue] = useState("");
  const [confirmState, setConfirmState] = useState<{ id: string; mode: "remove" | "block" } | null>(null);
  const directory = useDirectory();
  const social = useSocialStore();
  const { search } = social;
  const action = useAction();
  const term = query.trim();
  const requests = social.requests.filter((r) => r.friendship.status === "pending");

  useEffect(() => {
    if (!term) return;
    const timer = window.setTimeout(() => void search(term), 250);
    return () => { window.clearTimeout(timer); void search(""); };
  }, [term, search]);

  function requestButtons(id: string) {
    return (
      <div className="actions">
        <button className="button small" onClick={() => action.run(() => social.reply(id, false))}>拒绝</button>
        <button className="button small primary" onClick={() => action.run(() => social.reply(id, true))}>
          <Icon icon={Check} size={14} />通过
        </button>
      </div>
    );
  }

  const people = (term ? social.results : social.friends).filter((person) => person.id !== user.id);

  return (
    <fieldset disabled={action.busy}>
      {!showRequests && <div className="input-wrap">
        <Icon icon={Search} />
        <input data-initial-focus aria-label="搜索用户" value={query} placeholder="输入 HJM 号或昵称查找好友"
          onChange={(e) => { setQuery(e.target.value); action.clear(); }} />
      </div>}
      <ErrorLine retry={social.loadFriends}>{social.friendError}</ErrorLine>
      <ErrorLine retry={() => void search(term)}>{social.searchError}</ErrorLine>
      <ErrorLine>{action.error}</ErrorLine>
      {action.busy && <Spinner label="处理中…" />}
      {showRequests ? (
        <div className="people-list">
          {!requests.length && <div className="quiet-state">{social.loadingFriends ? <Spinner /> : "暂无待处理的申请"}</div>}
          {requests.map(({ friendship, requester, addressee }) => {
            const incoming = addressee.id === user.id;
            return (
              <div key={friendship.id} className="person-row">
                <Person person={incoming ? requester : addressee} directory={directory} />
                {incoming ? requestButtons(friendship.id) : <span className="meta secondary">等待对方通过</span>}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="people-list">
          <h3 className="section-label">{term ? "搜索结果" : "我的好友"} · {people.length}</h3>
          {social.searching || (social.loadingFriends && !people.length) ? <div className="quiet-state"><Spinner /></div>
            : !people.length && !social.searchError && <p className="quiet-state">
              {term ? "没有找到匹配的用户" : "还没有好友，输入 HJM 号或昵称开始添加。"}
            </p>}
          {people.map((person) => {
            const isFriend = social.friends.some((p) => p.id === person.id);
            const pending = requests.find((r) => r.requester.id === person.id || r.addressee.id === person.id);
            const editingRemark = remarkId === person.id;
            const confirming = confirmState?.id === person.id ? confirmState.mode : null;
            return (
              <div className="friend-entry" key={person.id}>
                <div className="person-row">
                  <Person person={person} directory={directory} />
                  {isFriend ? (
                    <div className="actions">
                      <button type="button" className="button small" onClick={() => action.run(() =>
                        enterRoom(() => api.request("createDM", { body: { user_id: person.id } })))}>
                        <Icon icon={MessageCircle} size={14} />发消息
                      </button>
                      <button type="button" className="icon-button" aria-label={"设置备注 " + person.display_name}
                        title="设置备注" onClick={() => {
                          setConfirmState(null);
                          setRemarkId(editingRemark ? null : person.id);
                          setRemarkValue(person.remark ?? "");
                        }}>
                        <Icon icon={Pencil} size={14} />
                      </button>
                      <button type="button" className="icon-button danger" aria-label={"删除好友 " + person.display_name}
                        title="删除好友" onClick={() => {
                          setRemarkId(null);
                          setConfirmState(confirming === "remove" ? null : { id: person.id, mode: "remove" });
                        }}>
                        <Icon icon={Trash2} size={14} />
                      </button>
                      <button type="button" className="icon-button danger" aria-label={"拉黑 " + person.display_name}
                        title="拉黑" onClick={() => {
                          setRemarkId(null);
                          setConfirmState(confirming === "block" ? null : { id: person.id, mode: "block" });
                        }}>
                        <Icon icon={Ban} size={14} />
                      </button>
                    </div>
                  ) : pending ? pending.requester.id === user.id ? <span className="meta secondary">已申请</span>
                    : requestButtons(pending.friendship.id)
                    : (
                      <div className="actions">
                        <button className="button small" onClick={() => action.run(() => social.requestFriend(person.id))}>
                          <Icon icon={UserRoundPlus} size={14} />添加好友
                        </button>
                      </div>
                    )}
                </div>
                {editingRemark && (
                  <form className="inline-subform" onSubmit={(e) => {
                    e.preventDefault();
                    void action.run(async () => {
                      await social.updateRemark(person.id, remarkValue.trim());
                      setRemarkId(null);
                    });
                  }}>
                    <input value={remarkValue} maxLength={64} placeholder="输入好友备注（留空清除）"
                      aria-label="好友备注" onChange={(e) => setRemarkValue(e.target.value)} />
                    <button type="submit" className="button small primary">保存</button>
                    <button type="button" className="button small" onClick={() => setRemarkId(null)}>取消</button>
                  </form>
                )}
                {confirming && (
                  <div className="inline-subform confirm">
                    <span className="meta secondary">
                      {confirming === "remove" ? "确认删除该好友？" : "确认拉黑该用户？拉黑后将无法互相发消息。"}
                    </span>
                    <button type="button" className="link danger" onClick={() => action.run(async () => {
                      if (confirming === "remove") await social.removeFriend(person.id);
                      else await social.blockUser(person.id);
                      setConfirmState(null);
                    })}>确认</button>
                    <button type="button" className="link secondary" onClick={() => setConfirmState(null)}>取消</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

export function SocialModal({ initialGroup, user }: { initialGroup: boolean; user: User }) {
  const [tab, setTab] = useState<Tab>(initialGroup ? "创建群聊" : "好友");
  const load = useSocialStore((s) => s.loadFriends);
  const busy = useUIStore((s) => s.busy);
  const directory = useDirectory();
  useEffect(() => { void load(); }, [load]);
  return (
    <Modal title="好友与会话">
      <div className="tabs">
        {tabs.map((item) => (
          <button key={item} aria-pressed={tab === item} disabled={busy} onClick={() => setTab(item)}>{item}</button>
        ))}
      </div>
      <div className="modal-scroll">
        {tab === "创建群聊" ? <CreateGroup />
          : tab === "黑名单" ? <BlockedList directory={directory} />
            : <Friends key={tab} user={user} showRequests={tab === "好友申请"} />}
      </div>
    </Modal>
  );
}
