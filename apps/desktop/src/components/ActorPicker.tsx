import type { Actor } from "@hjm/protocol";
import { useSocialStore } from "../stores/socialStore";
import { useUIStore } from "../stores/uiStore";
import { actorKey, useDirectory } from "./directory";
import { Avatar, ErrorLine, Spinner } from "./common";

export function ActorPicker({ exclude = [], selected, change }: {
  exclude?: Actor[]; selected: Actor[]; change(value: Actor[]): void;
}) {
  const social = useSocialStore();
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  const directory = useDirectory();
  const excluded = new Set(exclude.map(actorKey));
  const choices: Actor[] = [
    ...social.friends.map((p) => ({ actor_kind: "human" as const, actor_id: p.id })),
    ...(agentsEnabled
      ? social.agents.filter((a) => a.status === "active").map((a) => ({ actor_kind: "agent" as const, actor_id: a.id }))
      : []),
  ].filter((actor) => !excluded.has(actorKey(actor)));
  const loading = social.loadingFriends || (agentsEnabled && social.loadingAgents);

  return (
    <div className="actor-picker">
      <ErrorLine retry={social.loadFriends}>{social.friendError}</ErrorLine>
      {agentsEnabled && <ErrorLine retry={social.loadAgents}>{social.agentError}</ErrorLine>}
      {!choices.length && <div className="quiet-state">
        {loading ? <Spinner /> : agentsEnabled ? "没有可添加的好友或 Agent" : "没有可添加的好友"}
      </div>}
      {choices.map((actor) => {
        const person = directory.member(actor);
        const key = actorKey(actor);
        const checked = selected.some((p) => actorKey(p) === key);
        return (
          <label className="person-row" key={key}>
            <Avatar person={person} size="small" />
            <span className="person-label">
              <strong>{person.name}</strong>
              <span>{person.kind === "agent" && person.handle ? "@" + person.handle : person.chatNo ? "HJM 号 " + person.chatNo : ""}</span>
            </span>
            <input type="checkbox" checked={checked} onChange={() => change(checked
              ? selected.filter((p) => actorKey(p) !== key) : [...selected, actor])} />
          </label>
        );
      })}
    </div>
  );
}
