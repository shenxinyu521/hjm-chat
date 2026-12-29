import {
  AuthResponseSchema, type AuthResponse, type LoginRequest, type RegisterRequest, type User,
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
  restore(): Promise<void>;
  login(input: LoginRequest): Promise<void>;
  register(input: RegisterRequest): Promise<void>;
  logout(): Promise<void>;
  updateUser(user: User): void;
}

let revision = 0;
let restoring: Promise<void> | undefined;

export const api: HttpClient = new HttpClient({
  read: () => useAuthStore.getState().session,
  rotate(session) {
    persist(session);
    if (session) useAuthStore.setState({ session });
    else {
      revision++;
      useAuthStore.setState({ session, phase: "guest", error: "登录已失效，请重新登录" });
    }
  },
});

function accept(session: AuthResponse) {
  persist(session);
  useAuthStore.setState({ session, phase: "authenticated", error: "" });
}

export const useAuthStore = create<AuthState>((set, get) => ({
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
    if (version === revision) accept(session);
  },
  async logout() {
    const session = get().session;
    const version = ++revision;
    persist(null);
    set({ session: null, phase: "guest", error: "" });
    if (!session) return;
    try {
      await api.request("logout", { body: { refresh_token: session.refresh_token } });
    } catch {
      if (version === revision) set({ error: "本机已退出，未能确认服务端会话已注销" });
    }
  },
  updateUser(user) {
    const current = get().session;
    if (current?.user.id === user.id) accept({ ...current, user });
  },
}));
