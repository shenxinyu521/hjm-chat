import {
  AdminListAuditLogsQuerySchema, type AdminOverviewResponse, type Agent, type AgentStatus,
  type AuditLog, type CreateInviteRequest, type InviteCode, type RegistrationMode,
  type SystemSettings, type User, type UserStatus,
} from "@hjm/protocol";
import { create } from "zustand";
import { ApiError, errorText } from "../api/adminClient";
import { adminApi, useAdminAuthStore } from "./adminAuthStore";

interface AdminData {
  overview: AdminOverviewResponse | null;
  settings: SystemSettings | null;
  overviewLoading: boolean;
  overviewError: string;

  users: User[];
  usersTotal: number;
  usersOffset: number;
  usersLimit: number;
  usersQuery: string;
  usersStatus: UserStatus | "";
  usersLoading: boolean;
  usersError: string;

  invites: InviteCode[];
  invitesTotal: number;
  invitesOffset: number;
  invitesLimit: number;
  invitesLoading: boolean;
  invitesError: string;
  lastCreatedInvite: string | null;

  agents: Agent[];
  agentsTotal: number;
  agentsOffset: number;
  agentsLimit: number;
  agentsStatus: AgentStatus | "";
  agentsLoading: boolean;
  agentsError: string;

  auditLogs: AuditLog[];
  auditTotal: number;
  auditOffset: number;
  auditLimit: number;
  auditAction: string;
  auditActorId: string;
  auditLoading: boolean;
  auditError: string;
}

interface AdminState extends AdminData {
  loadOverview(): Promise<void>;
  updateRegistrationMode(mode: RegistrationMode): Promise<void>;
  loadUsers(params?: { q?: string; status?: UserStatus | ""; offset?: number; limit?: number }): Promise<void>;
  setUserStatus(id: string, status: UserStatus): Promise<void>;
  assignUserChatNo(id: string, chatNo: string): Promise<void>;
  loadInvites(offset?: number): Promise<void>;
  createInvite(body: CreateInviteRequest): Promise<void>;
  loadAgents(params?: { status?: AgentStatus | ""; offset?: number }): Promise<void>;
  revokeAgent(id: string): Promise<void>;
  loadAuditLogs(params?: { action?: string; actorId?: string; offset?: number }): Promise<void>;
  reset(): void;
}

function initialData(): AdminData {
  return {
    overview: null, settings: null, overviewLoading: false, overviewError: "",
    users: [], usersTotal: 0, usersOffset: 0, usersLimit: 20, usersQuery: "", usersStatus: "",
    usersLoading: false, usersError: "",
    invites: [], invitesTotal: 0, invitesOffset: 0, invitesLimit: 20, lastCreatedInvite: null,
    invitesLoading: false, invitesError: "",
    agents: [], agentsTotal: 0, agentsOffset: 0, agentsLimit: 20, agentsStatus: "",
    agentsLoading: false, agentsError: "",
    auditLogs: [], auditTotal: 0, auditOffset: 0, auditLimit: 20, auditAction: "", auditActorId: "",
    auditLoading: false, auditError: "",
  };
}

type Section = "overview" | "users" | "invites" | "agents" | "audit";

export const useAdminStore = create<AdminState>((set, get) => {
  let version = 0;
  const loads = new Map<Section, { version: number; controller: AbortController }>();
  const mutations = new Set<AbortController>();

  async function load(
    section: Section, filters: Partial<AdminData>,
    fetchPage: (signal: AbortSignal) => Promise<Partial<AdminData>>,
  ) {
    loads.get(section)?.controller.abort();
    const controller = new AbortController();
    const requestVersion = ++version;
    loads.set(section, { version: requestVersion, controller });
    const current = () => loads.get(section)?.version === requestVersion;
    const loading = `${section}Loading` as const;
    const errorKey = `${section}Error` as const;
    set({ ...filters, [loading]: true, [errorKey]: "" });
    try {
      const data = await fetchPage(controller.signal);
      if (current()) set({ ...data, [loading]: false });
    } catch (error) {
      // Stop the other overview request if either half failed.
      controller.abort();
      if (current()) set({ [loading]: false, [errorKey]: errorText(error) });
    } finally {
      if (current()) loads.delete(section);
    }
  }

  // Writes are independent of pagination. Only reset cancels them all.
  async function mutate<T>(
    section: Section, request: (signal: AbortSignal) => Promise<T>, apply: (data: T) => void | Promise<void>,
  ) {
    const controller = new AbortController();
    mutations.add(controller);
    const errorKey = `${section}Error` as const;
    set({ [errorKey]: "" });
    try {
      const data = await request(controller.signal);
      if (!controller.signal.aborted) await apply(data);
    } catch (error) {
      if (controller.signal.aborted) return;
      set({ [errorKey]: errorText(error) });
      throw error;
    } finally {
      mutations.delete(controller);
    }
  }

  function replaceUser(id: string, user: User) {
    if (user.id.toLowerCase() !== id.toLowerCase()) throw new ApiError("服务响应中的用户与请求不一致");
    const auth = useAdminAuthStore.getState();
    const self = auth.session?.user.id === user.id ? auth.session.user : null;
    const existing = get().users.find((row) => row.id === user.id);
    // Status and chat number changes both return a full user. A late response
    // must not roll back a newer server revision in the page or the session.
    const updated = Date.parse(user.updated_at);
    if ([existing, self].some((row) => row && Date.parse(row.updated_at) > updated)) return;
    set(({ users }) => ({ users: users.map((row) => row.id === user.id ? user : row) }));
    if (self) auth.updateCurrentUser(user);
    // A page requested before this write can still contain the old row.
    if (loads.has("users")) void get().loadUsers();
  }

  return {
    ...initialData(),

    loadOverview() {
      return load("overview", {}, async (signal) => {
        const [overview, { settings }] = await Promise.all([
          adminApi.request("adminOverview", { signal }),
          adminApi.request("getSettings", { signal }),
        ]);
        return { overview, settings };
      });
    },

    updateRegistrationMode(mode) {
      return mutate("overview", (signal) => adminApi.request("updateSettings", {
        body: { registration_mode: { mode } }, signal,
      }), ({ settings }) => {
        set({ settings });
        return get().loadOverview();
      });
    },

    loadUsers(params = {}) {
      const state = get();
      const q = (params.q ?? state.usersQuery).trim();
      const status = params.status ?? state.usersStatus;
      const limit = params.limit ?? state.usersLimit;
      const changed = q !== state.usersQuery || status !== state.usersStatus || limit !== state.usersLimit;
      const offset = params.offset ?? (changed ? 0 : state.usersOffset);
      const filters = {
        usersQuery: q, usersStatus: status, usersOffset: offset, usersLimit: limit,
        ...(changed && { usersTotal: 0 }),
        ...((changed || offset !== state.usersOffset) && { users: [] }),
      };
      return load("users", filters, async (signal) => {
        const { users, total } = await adminApi.request("adminListUsers", {
          query: { ...(q && { q }), ...(status && { status }), limit, offset }, signal,
        });
        return { users, usersTotal: total };
      });
    },

    setUserStatus(id, status) {
      return mutate("users", (signal) => adminApi.request("updateUserStatus", {
        path: { id }, body: { status }, signal,
      }), ({ user }) => {
        replaceUser(id, user);
        if (useAdminAuthStore.getState().phase === "authenticated") void get().loadOverview();
      });
    },

    assignUserChatNo(id, chatNo) {
      return mutate("users", (signal) => adminApi.request("assignUserChatNo", {
        path: { id }, body: { chat_no: chatNo.trim() }, signal,
      }), ({ user }) => replaceUser(id, user));
    },

    loadInvites(offset = get().invitesOffset) {
      const { invitesLimit: limit, invitesOffset } = get();
      const filters = { invitesOffset: offset, ...(offset !== invitesOffset && { invites: [] }) };
      return load("invites", filters, async (signal) => {
        const { invites, total } = await adminApi.request("adminListInvites", {
          query: { limit, offset }, signal,
        });
        return { invites, invitesTotal: total };
      });
    },

    createInvite(body) {
      return mutate("invites", (signal) => adminApi.request("createInvite", { body, signal }), async ({ invite }) => {
        set({ lastCreatedInvite: invite.code });
        await Promise.all([get().loadInvites(0), get().loadOverview()]);
      });
    },

    loadAgents(params = {}) {
      const { agentsStatus, agentsOffset, agentsLimit: limit } = get();
      const status = params.status ?? agentsStatus;
      const changed = status !== agentsStatus;
      const offset = params.offset ?? (changed ? 0 : agentsOffset);
      const filters = {
        agentsStatus: status, agentsOffset: offset,
        ...(changed && { agentsTotal: 0 }),
        ...((changed || offset !== agentsOffset) && { agents: [] }),
      };
      return load("agents", filters, async (signal) => {
        const { agents, total } = await adminApi.request("adminListAgents", {
          query: { ...(status && { status }), limit, offset }, signal,
        });
        return { agents, agentsTotal: total };
      });
    },

    revokeAgent(id) {
      return mutate("agents", (signal) => adminApi.request("revokeAgent", { path: { id }, signal }), ({ agent }) => {
        if (agent.id.toLowerCase() !== id.toLowerCase()) throw new ApiError("服务响应中的 Agent 与请求不一致");
        set(({ agents }) => ({ agents: agents.map((row) => row.id === agent.id ? agent : row) }));
        if (loads.has("agents")) void get().loadAgents();
        void get().loadOverview();
      });
    },

    loadAuditLogs(params = {}) {
      const state = get();
      const action = (params.action ?? state.auditAction).trim();
      const actorId = (params.actorId ?? state.auditActorId).trim();
      const changed = action !== state.auditAction || actorId !== state.auditActorId;
      const offset = params.offset ?? (changed ? 0 : state.auditOffset);
      const filters = {
        auditAction: action, auditActorId: actorId, auditOffset: offset,
        ...(changed && { auditTotal: 0 }),
        ...((changed || offset !== state.auditOffset) && { auditLogs: [] }),
      };
      return load("audit", filters, async (signal) => {
        if (actorId && !AdminListAuditLogsQuerySchema.shape.actor_id.safeParse(actorId).success) {
          throw new ApiError("操作者 ID 必须是有效的 UUID");
        }
        const { logs, total } = await adminApi.request("adminListAuditLogs", {
          query: { ...(action && { action }), ...(actorId && { actor_id: actorId }), limit: state.auditLimit, offset },
          signal,
        });
        return { auditLogs: logs, auditTotal: total };
      });
    },

    reset() {
      for (const { controller } of loads.values()) controller.abort();
      loads.clear();
      for (const controller of mutations) controller.abort();
      mutations.clear();
      set(initialData());
    },
  };
});
