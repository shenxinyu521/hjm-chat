import { useEffect, useState } from "react";
import { Check, MessageCircle, Search, UserRoundPlus } from "lucide-react";
import type { Actor, PublicUser, User } from "@hjm/protocol";
import { api } from "../../stores/authStore";
import { useSocialStore } from "../../stores/socialStore";
import { useUIStore } from "../../stores/uiStore";
import { ActorPicker } from "../ActorPicker";
import { Avatar, ErrorLine, Icon, Spinner, useAction } from "../common";
import { useDirectory, type Directory } from "../directory";
import { enterRoom } from "./actions";
import { Modal } from "./Modal";

const tabs = ["好友", "好友申请", "创建群聊"] as const;

function Person({ person, directory }: { person: PublicUser; directory: Directory }) {
  return (
    <>
      <Avatar person={{ ...directory.profile("human", person.id), name: person.display_name, avatar: person.avatar_url }} />
      <div className="person-label"><strong>{person.display_name}</strong><span>@{person.username}</span></div>
    </>
  );
}

function CreateGroup() {
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<Actor[]>([]);
  const action = useAction();
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      void action.run(() => enterRoom(() => api.request("createGroup", { body: { title: title.trim(), members } })));
    }}>
      <fieldset className="form-stack" disabled={action.busy}>
        <label>群聊名称
          <input required value={title} placeholder="输入群聊名称" onChange={(event) => setTitle(event.target.value)} />
        </label>
        <div>
          <h3 className="section-label">选择好友或 Agent · 已选 {members.length}</h3>
          <ActorPicker selected={members} change={setMembers} />
        </div>
        <ErrorLine>{action.error}</ErrorLine>
        <button type="submit" className="button primary" disabled={!members.length || !title.trim()}>
          {action.busy ? <Spinner label="正在创建…" /> : "创建群聊"}
        </button>
      </fieldset>
    </form>
  );
}

function Friends({ user, showRequests }: { user: User; showRequests: boolean }) {
  const [query, setQuery] = useState("");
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

  function chat(id: string) {
    return (
      <button className="button small" onClick={() => action.run(() =>
        enterRoom(() => api.request("createDM", { body: { user_id: id } })))}>
        <Icon icon={MessageCircle} size={14} />发消息
      </button>
    );
  }

  const people = (term ? social.results : social.friends).filter((person) => person.id !== user.id);

  return (
    <fieldset disabled={action.busy}>
      {!showRequests && <div className="input-wrap">
        <Icon icon={Search} />
        <input data-initial-focus aria-label="搜索用户" value={query} placeholder="搜索用户名或昵称，添加好友"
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
              {term ? "没有找到匹配的用户" : "还没有好友，搜索用户名开始添加。"}
            </p>}
          {people.map((person) => {
            const friend = social.friends.some((p) => p.id === person.id);
            const pending = requests.find((r) => r.requester.id === person.id || r.addressee.id === person.id);
            return (
              <div className="person-row" key={person.id}>
                <Person person={person} directory={directory} />
                {friend ? chat(person.id)
                  : pending ? pending.requester.id === user.id ? <span className="meta secondary">已申请</span>
                    : requestButtons(pending.friendship.id)
                    : <button className="button small" onClick={() => action.run(() => social.requestFriend(person.id))}>
                      <Icon icon={UserRoundPlus} size={14} />添加好友
                    </button>}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

export function SocialModal({ initialGroup, user }: { initialGroup: boolean; user: User }) {
  const [tab, setTab] = useState<typeof tabs[number]>(initialGroup ? "创建群聊" : "好友");
  const load = useSocialStore((s) => s.loadFriends);
  const busy = useUIStore((s) => s.busy);
  useEffect(() => { void load(); }, [load]);
  return (
    <Modal title="好友与会话">
      <div className="tabs">
        {tabs.map((item) => (
          <button key={item} aria-pressed={tab === item} disabled={busy} onClick={() => setTab(item)}>{item}</button>
        ))}
      </div>
      <div className="modal-scroll">
        {tab === "创建群聊" ? <CreateGroup /> : <Friends key={tab} user={user} showRequests={tab === "好友申请"} />}
      </div>
    </Modal>
  );
}
