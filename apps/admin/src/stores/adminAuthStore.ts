import { AuthResponseSchema, type AuthResponse, type LoginRequest, type User } from "@hjm/protocol";
import { create } from "zustand";
import { AdminClient, ApiError, errorText } from "../api/adminClient";
import { readStorage, writeStorage } from "../lib/storage";
import { useAdminStore } from "./adminStore";

const storageKey = "hjm-admin.session";
const noAccess = "该账号无管理后台访问权限（仅限所有者或管理员）";
const suspended = "账号已被封禁，请联系管理员";

export function isAdminRole(role?: string): boolean {
  return role === "owner" || role === "admin";
}

function denial(user: User): string {
  if (!isAdminRole(user.role)) return noAccess;
  return user.status === "active" ? "" : suspended;
}

function readSession(): AuthResponse | null {
  const raw = readStorage(storageKey);
  if (raw === null) return null;
  try {
    const parsed = AuthResponseSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // An invalid cache must not prevent the next login.
  }
  writeStorage(storageKey, null);
  return null;
}

interface AdminAuthState {
  session: AuthResponse | null;
  phase: "guest" | "restoring" | "unavailable" | "authenticated";
  error: string;
  login(input: LoginRequest): Promise<void>;
  restore(): Promise<void>;
  logout(): Promise<void>;
  updateCurrentUser(user: User): void;
}

let revision = 0;
let restoring: Promise<void> | undefined;

function clearSession(error = "") {
  revision++;
  restoring = undefined;
  writeStorage(storageKey, null);
  useAdminAuthStore.setState({ session: null, phase: "guest", error });
  useAdminStore.getState().reset();
}

function saveSession(session: AuthResponse, authenticated = false) {
  writeStorage(storageKey, JSON.stringify(session));
  useAdminAuthStore.setState(authenticated ? { session, phase: "authenticated", error: "" } : { session });
}

async function revoke(session: AuthResponse): Promise<boolean> {
  try {
    await adminApi.request("logout", { body: { refresh_token: session.refresh_token } });
    return true;
  } catch {
    // A failed server logout must never reinstate a rejected or cleared session.
    return false;
  }
}

export const adminApi: AdminClient = new AdminClient({
  read(operation) {
    const { session, phase } = useAdminAuthStore.getState();
    if (operation === "getMe") return session;
    return phase === "authenticated" && session && !denial(session.user) ? session : null;
  },
  revision: () => revision,
  rotate(session) {
    if (!session) return clearSession("登录已失效，请重新登录");
    const reason = denial(session.user);
    if (reason) {
      clearSession(reason);
      void revoke(session);
      return;
    }
    saveSession(session);
  },
});

export const useAdminAuthStore = create<AdminAuthState>((set, get) => ({
  session: readSession(),
  phase: "restoring",
  error: "",

  async login(body) {
    const previous = get().session;
    clearSession();
    if (previous) void revoke(previous);
    const version = revision;
    let session: AuthResponse;
    try {
      session = await adminApi.request("login", { body });
    } catch (error) {
      if (version === revision) set({ error: errorText(error) });
      throw error;
    }
    if (version !== revision) {
      await revoke(session);
      return;
    }
    const reason = denial(session.user);
    if (reason) {
      clearSession(reason);
      await revoke(session);
      throw new ApiError(reason, 403);
    }
    saveSession(session, true);
  },

  restore() {
    if (restoring) return restoring;
    if (!get().session) {
      set({ phase: "guest" });
      return Promise.resolve();
    }
    const version = revision;
    set({ phase: "restoring", error: "" });
    restoring = adminApi.request("getMe").then(async ({ user }) => {
      const current = get().session;
      if (!current || version !== revision) return;
      const reason = current.user.id === user.id ? denial(user) : "登录账号已变更，请重新登录";
      if (reason) {
        clearSession(reason);
        await revoke(current);
        return;
      }
      // getMe may have refreshed both tokens during validation.
      saveSession({ ...current, user }, true);
    }).catch(async (error) => {
      const current = get().session;
      if (!current || version !== revision) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        clearSession(error.detail?.code === "suspended" ? suspended : noAccess);
        await revoke(current);
        return;
      }
      set({ phase: "unavailable", error: errorText(error) });
    }).finally(() => {
      if (version === revision) restoring = undefined;
    });
    return restoring;
  },

  async logout() {
    const { session } = get();
    clearSession();
    const version = revision;
    if (session && !await revoke(session) && version === revision) {
      set({ error: "本机已退出，未能确认服务端会话已注销" });
    }
  },

  updateCurrentUser(user) {
    const { session } = get();
    if (!session || session.user.id !== user.id) return;
    const reason = denial(user);
    if (reason) {
      clearSession(reason);
      void revoke(session);
      return;
    }
    saveSession({ ...session, user });
  },
}));
