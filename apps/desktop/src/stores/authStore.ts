import {
  AuthResponseSchema, type AuthResponse, type ChangePasswordRequest, type LoginRequest,
  type RegisterRequest, type SessionInfo, type UpdateProfileRequest, type User,
} from "@hjm/protocol";
import { create } from "zustand";
import { HttpClient, errorText } from "../api/httpClient";

const storageKey = "hjm-chat.session";

function readSession(): AuthResponse | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw) {
      const parsed = AuthResponseSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // Private browsing and a corrupted cache must both allow a fresh login.
  }
  return null;
}

function persist(session: AuthResponse | null) {
  try {
    if (session) window.localStorage.setItem(storageKey, JSON.stringify(session));
    else window.localStorage.removeItem(storageKey);
  } catch {
    // A denied write still leaves a usable in-memory session.
  }
}

interface AuthState {
  session: AuthResponse | null;
  phase: "guest" | "restoring" | "unavailable" | "authenticated";
  error: string;
  newlyIssuedChatNo: string | null;
  sessions: SessionInfo[];
  loadingSessions: boolean;
  sessionsError: string;
  restore(): Promise<void>;
  login(input: LoginRequest): Promise<void>;
  register(input: RegisterRequest): Promise<void>;
  clearNewlyIssuedChatNo(): void;
  logout(): Promise<void>;
  reset(): void;
  updateUser(user: User): void;
  updateProfile(body: UpdateProfileRequest): Promise<User>;
  changePassword(body: ChangePasswordRequest): Promise<void>;
  loadSessions(): Promise<void>;
  revokeSession(id: string): Promise<void>;
}

let revision = 0;
let sessionsVersion = 0;
let restoring: Promise<void> | undefined;

const accountDefaults = {
  newlyIssuedChatNo: null, sessions: [], loadingSessions: false, sessionsError: "",
};

function clearSession(error = "") {
  revision++;
  sessionsVersion++;
  persist(null);
  useAuthStore.setState({ ...accountDefaults, session: null, phase: "guest", error });
}

export const api: HttpClient = new HttpClient({
  read: () => useAuthStore.getState().session,
  rotate(session) {
    if (!session) return clearSession("登录已失效，请重新登录");
    persist(session);
    useAuthStore.setState({ session });
  },
});

function accept(session: AuthResponse, newlyIssuedChatNo: string | null = null) {
  sessionsVersion++;
  persist(session);
  useAuthStore.setState({ ...accountDefaults, session, newlyIssuedChatNo, phase: "authenticated", error: "" });
}

export const useAuthStore = create<AuthState>((set, get) => ({
  ...accountDefaults,
  session: readSession(),
  phase: "restoring",
  error: "",
  restore() {
    if (restoring) return restoring;
    const { session, phase } = get();
    if (!session || phase === "authenticated") {
      if (!session) set({ phase: "guest" });
      return Promise.resolve();
    }
    const version = ++revision;
    set({ phase: "restoring", error: "" });
    restoring = api.request("getMe").then(({ user }) => {
      const current = get().session;
      if (!current || version !== revision) return;
      if (current.user.id !== user.id || user.status !== "active") {
        return get().logout();
      }
      accept({ ...current, user });
    }).catch((error) => {
      if (version === revision) set({ phase: "unavailable", error: errorText(error) });
    }).finally(() => { restoring = undefined; });
    return restoring;
  },
  async login(body) {
    const version = ++revision;
    set({ error: "" });
    const session = await api.request("login", { body });
    if (version === revision) accept(session);
  },
  async register(body) {
    const version = ++revision;
    set({ error: "" });
    const session = await api.request("register", { body });
    if (version === revision) accept(session, session.user.chat_no);
  },
  clearNewlyIssuedChatNo: () => set({ newlyIssuedChatNo: null }),
  reset: () => clearSession(),
  async logout() {
    const session = get().session;
    clearSession();
    const version = revision;
    if (!session) return;
    try {
      await api.request("logout", { body: { refresh_token: session.refresh_token } });
    } catch {
      if (version === revision) set({ error: "本机已退出，未能确认服务端会话已注销" });
    }
  },
  updateUser(user) {
    const current = get().session;
    if (current?.user.id !== user.id) return;
    const session = { ...current, user };
    persist(session);
    set({ session, phase: "authenticated", error: "" });
  },
  async updateProfile(body) {
    const version = revision;
    const { user } = await api.request("updateProfile", { body });
    if (version === revision) get().updateUser(user);
    return user;
  },
  async changePassword(body) {
    const version = revision;
    await api.request("changePassword", { body });
    if (version !== revision) return;
    // Changing the password revokes all other devices.
    sessionsVersion++;
    set(({ sessions }) => ({ sessions: sessions.filter((s) => s.is_current), loadingSessions: false }));
  },
  async loadSessions() {
    const version = ++sessionsVersion;
    set({ loadingSessions: true, sessionsError: "" });
    try {
      const { sessions } = await api.request("listSessions");
      if (version === sessionsVersion) set({ sessions });
    } catch (error) {
      if (version === sessionsVersion) set({ sessionsError: errorText(error) });
    } finally {
      if (version === sessionsVersion) set({ loadingSessions: false });
    }
  },
  async revokeSession(id) {
    const version = revision;
    const current = get().sessions.some((s) => s.id === id && s.is_current);
    await api.request("revokeSession", { path: { id } });
    if (version !== revision) return;
    if (current) return clearSession();
    sessionsVersion++;
    set(({ sessions }) => ({ sessions: sessions.filter((s) => s.id !== id), loadingSessions: false }));
  },
}));
