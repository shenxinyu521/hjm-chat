import { useMemo } from "react";
import type { Actor, Agent, Conversation, SenderKind } from "@hjm/protocol";
import { resolveMediaUrl } from "../api/httpClient";
import { useAuthStore } from "../stores/authStore";
import { useChatStore } from "../stores/chatStore";
import { useSocialStore } from "../stores/socialStore";

export interface Profile {
  kind: SenderKind | "group";
  id: string;
  name: string;
  realName?: string;
  handle?: string;
  chatNo?: string;
  groupNo?: string;
  bio?: string;
  remark?: string;
  avatar?: string;
  online?: boolean;
  agent?: Agent;
}

export type Directory = ReturnType<typeof useDirectory>;

export function actorKey(actor: Actor) {
  return actor.actor_kind + ":" + actor.actor_id;
}

export function useDirectory() {
  const user = useAuthStore((s) => s.session?.user);
  const friends = useSocialStore((s) => s.friends);
  const requests = useSocialStore((s) => s.requests);
  const blocked = useSocialStore((s) => s.blocked);
  const agents = useSocialStore((s) => s.agents);
  const usersOnline = useChatStore((s) => s.onlineUsers);
  const agentsOnline = useChatStore((s) => s.onlineAgents);

  return useMemo(() => {
    const people = new Map<string, {
      id: string; chat_no: string; username: string; display_name: string; avatar_url: string;
      bio?: string; remark?: string;
    }>();
    for (const item of blocked) people.set(item.id, item);
    for (const { requester, addressee } of requests) {
      people.set(requester.id, requester);
      people.set(addressee.id, addressee);
    }
    for (const friend of friends) people.set(friend.id, friend);
    if (user) people.set(user.id, user);
    const bots = new Map(agents.map((agent) => [agent.id, agent]));

    function profile(kind: SenderKind, id: string): Profile {
      if (kind === "system") return { kind, id, name: "系统消息" };
      if (kind === "agent") {
        const agent = bots.get(id);
        return {
          kind, id, name: agent?.display_name || "Agent " + id.slice(0, 6), handle: agent?.handle,
          avatar: agent?.avatar_url ? resolveMediaUrl(agent.avatar_url) : "",
          online: agentsOnline.has(id) && (!agent || agent.status === "active"), agent,
        };
      }
      const person = people.get(id);
      const realName = person?.display_name || "用户 " + id.slice(0, 6);
      const remark = person?.remark?.trim() || "";
      return {
        kind, id,
        name: remark || realName,
        realName,
        handle: person?.username,
        chatNo: person?.chat_no,
        bio: person?.bio,
        remark: remark || undefined,
        avatar: person?.avatar_url ? resolveMediaUrl(person.avatar_url) : "",
        online: usersOnline.has(id),
      };
    }

    function member(actor: Actor) {
      return profile(actor.actor_kind, actor.actor_id);
    }

    function room(conversation: Conversation): Profile {
      if (conversation.kind === "group") return {
        kind: "group", id: conversation.id, name: conversation.title || "群聊",
        groupNo: conversation.group_no ?? undefined,
        avatar: conversation.avatar_url ? resolveMediaUrl(conversation.avatar_url) : "",
      };
      const kind = conversation.kind === "agent_dm" ? "agent" : "human";
      const peer = conversation.members?.find((m) => m.actor_kind === kind && (kind === "agent" || m.actor_id !== user?.id));
      const peerId = peer?.actor_id ?? conversation.direct_key?.split(":").slice(1).find((id) => id !== user?.id);
      const other = profile(kind, peerId ?? "");
      return {
        ...other,
        name: conversation.title || other.name,
        avatar: conversation.avatar_url ? resolveMediaUrl(conversation.avatar_url) : other.avatar,
      };
    }

    return { profile, member, room, me: user?.id ?? "" };
  }, [user, friends, requests, blocked, agents, usersOnline, agentsOnline]);
}

export function timeLabel(iso: string, withDate = false) {
  const date = new Date(iso);
  const today = new Date();
  const hhmm = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (!withDate && date.toDateString() === today.toDateString()) return hhmm;
  const monthDay = (date.getMonth() + 1) + "/" + date.getDate();
  return withDate ? monthDay + " " + hhmm : monthDay;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(/\.0$/, "") + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
}

export function canAdmin(role: string) {
  return role === "admin" || role === "owner";
}
