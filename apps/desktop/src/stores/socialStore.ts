import type {
  Agent, AgentTokenResponse, CreateAgentRequest, FriendRequest, PublicUser, UpdateAgentRequest,
} from "@hjm/protocol";
import { create } from "zustand";
import { errorText } from "../api/httpClient";
import { api } from "./authStore";

interface SocialState {
  friends: PublicUser[];
  requests: FriendRequest[];
  agents: Agent[];
  results: PublicUser[];
  secret: AgentTokenResponse | null;
  loadingFriends: boolean;
  loadingAgents: boolean;
  searching: boolean;
  friendError: string;
  agentError: string;
  searchError: string;
  loadFriends(): Promise<void>;
  loadAgents(): Promise<void>;
  search(q: string): Promise<void>;
  requestFriend(id: string): Promise<void>;
  reply(id: string, accept: boolean): Promise<void>;
  createAgent(body: CreateAgentRequest): Promise<void>;
  updateAgent(id: string, body: UpdateAgentRequest): Promise<void>;
  saveAgent(agent: Agent): void;
  rotateToken(id: string): Promise<void>;
  deleteAgent(id: string): Promise<void>;
  clearSecret(): void;
  reset(): void;
}

const initial = {
  friends: [], requests: [], agents: [], results: [], secret: null,
  loadingFriends: false, loadingAgents: false, searching: false,
  friendError: "", agentError: "", searchError: "",
};

export const useSocialStore = create<SocialState>((set, get) => {
  let epoch = 0;
  let friendsVersion = 0;
  let agentsVersion = 0;
  let queryVersion = 0;
  let searchController: AbortController | undefined;

  function saveAgent(agent: Agent) {
    agentsVersion++;
    set(({ agents }) => ({
      loadingAgents: false,
      agents: agents.some((a) => a.id === agent.id)
        ? agents.map((a) => a.id === agent.id ? agent : a)
        : [agent, ...agents],
    }));
  }

  return {
    ...initial,
    async loadFriends() {
      const version = ++friendsVersion;
      set({ loadingFriends: true, friendError: "" });
      try {
        const [{ friends }, { requests }] = await Promise.all([
          api.request("listFriends"), api.request("listFriendRequests"),
        ]);
        if (version === friendsVersion) set({ friends, requests });
      } catch (error) {
        if (version === friendsVersion) set({ friendError: errorText(error) });
      } finally {
        if (version === friendsVersion) set({ loadingFriends: false });
      }
    },
    async loadAgents() {
      const version = ++agentsVersion;
      set({ loadingAgents: true, agentError: "" });
      try {
        const { agents } = await api.request("listAgents");
        if (version === agentsVersion) set({ agents });
      } catch (error) {
        if (version === agentsVersion) set({ agentError: errorText(error) });
      } finally {
        if (version === agentsVersion) set({ loadingAgents: false });
      }
    },
    async search(q) {
      const version = ++queryVersion;
      searchController?.abort();
      set({ searching: !!q, results: [], searchError: "" });
      if (!q) return;
      searchController = new AbortController();
      try {
        const result = await api.request("searchUsers", { query: { q }, signal: searchController.signal });
        if (version === queryVersion) set({ results: result.users });
      } catch (error) {
        if (version === queryVersion) set({ searchError: errorText(error) });
      } finally {
        if (version === queryVersion) set({ searching: false });
      }
    },
    async requestFriend(id) {
      const current = epoch;
      await api.request("createFriendRequest", { body: { addressee_id: id } });
      if (current === epoch) await get().loadFriends();
    },
    async reply(id, accept) {
      const current = epoch;
      if (accept) await api.request("acceptFriendRequest", { path: { id } });
      else await api.request("rejectFriendRequest", { path: { id } });
      if (current === epoch) await get().loadFriends();
    },
    saveAgent,
    async createAgent(body) {
      const current = epoch;
      const secret = await api.request("createAgent", { body });
      if (current !== epoch) return;
      saveAgent(secret.agent);
      set({ secret });
    },
    async updateAgent(id, body) {
      const current = epoch;
      const { agent } = await api.request("updateAgent", { path: { id }, body });
      if (current === epoch) saveAgent(agent);
    },
    async rotateToken(id) {
      const current = epoch;
      const secret = await api.request("rotateAgentToken", { path: { id } });
      if (current !== epoch) return;
      saveAgent(secret.agent);
      set({ secret });
    },
    async deleteAgent(id) {
      const current = epoch;
      await api.request("deleteAgent", { path: { id } });
      if (current !== epoch) return;
      agentsVersion++;
      set(({ agents }) => ({ agents: agents.filter((a) => a.id !== id), loadingAgents: false }));
    },
    clearSecret: () => set({ secret: null }),
    reset() {
      epoch++;
      friendsVersion++;
      agentsVersion++;
      queryVersion++;
      searchController?.abort();
      set(initial);
    },
  };
});
