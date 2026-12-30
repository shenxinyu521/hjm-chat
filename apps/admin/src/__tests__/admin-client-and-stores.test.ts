import type {
  AdminOverviewResponse, Agent, AuditLog, AuthResponse, InviteCode, SystemSettings, User,
} from "@hjm/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, errorText } from "../api/adminClient";
import { adminApi, isAdminRole, useAdminAuthStore } from "../stores/adminAuthStore";
import { useAdminStore } from "../stores/adminStore";

const now = "2026-12-30T00:00:00Z";
const owner: User = {
  id: "bf93d425-b966-485f-8e53-75ee9007fc74", username: "owner", display_name: "管理员",
  role: "owner", chat_no: "10001", email: "owner@example.com", avatar_url: "",
  status: "active", created_at: now, updated_at: now,
};
const member: User = {
  ...owner, id: "85d249a4-07bc-4b9a-9ec9-90734a06261a", username: "member",
  role: "member", chat_no: "10002", email: "member@example.com", display_name: "普通用户",
};
const session: AuthResponse = {
  user: owner, access_token: "test-access", refresh_token: "test-refresh", expires_at: now,
};
const rotated = { ...session, access_token: "new-access", refresh_token: "new-refresh" };
const credentials = { identifier: "owner", password: "test-password" };
const overview: AdminOverviewResponse = {
  user_count: 12, online_connections: 7, online_agents: 2, messages_today: 43,
};
const settings: SystemSettings = { registration_mode: { mode: "open" } };
const invite: InviteCode = {
  code: "sample-invite", created_by: owner.id, max_uses: 3, used_count: 0, created_at: now, expires_at: null,
};
const agent: Agent = {
  id: "cf686948-bc91-4731-a39b-c61e7794b472", owner_user_id: owner.id,
  handle: "test-agent", display_name: "测试助手", description: "", avatar_url: "", mode: "reverse_ws",
  status: "active", capabilities: {}, token_prefix: "test-prefix", last_seen_at: null,
  created_at: now, updated_at: now,
};
const log: AuditLog = {
  id: 1, actor_id: owner.id, actor_kind: "human", action: "admin.agent.revoke",
  target_type: "agent", target_id: agent.id, metadata: {}, ip_address: "127.0.0.1", created_at: now,
};

const storageKey = "hjm-admin.session";
const denied = "该账号无管理后台访问权限（仅限所有者或管理员）";
const auth = useAdminAuthStore.getState;
const admin = useAdminStore.getState;
const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let calls: typeof fetcher.mock.calls;
const ok = () => Response.json({ ok: true });
const failure = (code: string, status: number) => Response.json({ error: { code, message: "Error" } }, { status });
const unauthorized = () => failure("unauthorized", 401);
const bearer = (init: RequestInit) => new Headers(init.headers).get("Authorization");

function deferred<T = Response>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockOverview(config = settings) {
  fetcher.mockResolvedValueOnce(Response.json(overview)).mockResolvedValueOnce(Response.json({ settings: config }));
}

async function reloadAuth() {
  vi.resetModules();
  const { useAdminAuthStore } = await import("../stores/adminAuthStore");
  return useAdminAuthStore.getState;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubEnv("VITE_API_BASE_URL", "");
  vi.stubGlobal("fetch", fetcher.mockReset());
  calls = fetcher.mock.calls;
  useAdminAuthStore.setState({ session, phase: "authenticated", error: "" });
  admin().reset();
});

afterEach(() => {
  admin().reset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("adminClient · 契约 HTTP", () => {
  it("encodes GET filters and sends validated PATCH and POST requests under a configured origin", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://admin.example.com/");
    fetcher.mockResolvedValueOnce(Response.json({ users: [owner], total: 1 }))
      .mockResolvedValueOnce(Response.json({ user: member }))
      .mockResolvedValueOnce(Response.json({ invite }, { status: 201 }));
    const query = { q: "张 三+&?", status: "active", limit: 5, offset: 10 } as const;
    await expect(adminApi.request("adminListUsers", { query })).resolves.toEqual({ users: [owner], total: 1 });
    await adminApi.request("updateUserStatus", { path: { id: member.id }, body: { status: "active" } });
    await adminApi.request("createInvite", { body: { max_uses: 3 } });
    const base = "https://admin.example.com/api/v1/admin";
    expect(calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      [base + "/users?q=%E5%BC%A0+%E4%B8%89%2B%26%3F&status=active&limit=5&offset=10", "GET", undefined],
      [base + "/users/" + member.id + "/status", "PATCH", JSON.stringify({ status: "active" })],
      [base + "/invites", "POST", JSON.stringify({ max_uses: 3 })],
    ]);
    for (const [, init] of calls) {
      expect(bearer(init)).toBe("Bearer test-access");
      expect(new Headers(init.headers).get("Content-Type")).toBe(init.body ? "application/json" : null);
      expect(init.cache).toBe("no-store");
    }
  });

  it("refuses invalid input before sending and rejects malformed JSON, wrong shapes and wrong status", async () => {
    await expect(adminApi.request("revokeAgent", { path: { id: "invalid" } })).rejects.toThrow("路径参数");
    await expect(adminApi.request("adminListUsers", { query: { q: "" } })).rejects.toThrow("查询条件");
    await expect(adminApi.request("adminListAgents", { query: { limit: 101 } })).rejects.toThrow("查询条件");
    await expect(adminApi.request("assignUserChatNo", {
      path: { id: member.id }, body: { chat_no: "00001" },
    })).rejects.toThrow("输入内容");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(new Response("<html>"))
      .mockResolvedValueOnce(Response.json({ users: [{ ...owner, role: "root" }], total: 1 }))
      .mockResolvedValueOnce(Response.json({ invite }));
    await expect(adminApi.request("getMe")).rejects.toThrow("服务响应格式异常");
    await expect(adminApi.request("adminListUsers", { query: {} })).rejects.toThrow("服务响应格式异常");
    await expect(adminApi.request("createInvite", { body: {} })).rejects.toMatchObject({ status: 200 });
  });

  it.each([
    ["rate_limited", 429, "频繁"], ["invalid_request", 400, "输入"], ["forbidden", 403, "权限"],
    ["unauthorized", 401, "重新登录"], ["conflict", 409, "已存在"], ["suspended", 403, "封禁"],
    ["db_unavailable", 503, "数据库"], ["last_owner", 409, "最后一位所有者"],
  ] as const)("localizes %s and preserves the error detail", async (code, status, text) => {
    fetcher.mockResolvedValueOnce(failure(code, status));
    const error = await adminApi.request("login", { body: credentials }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, detail: { code } });
    expect(errorText(error)).toContain(text);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rotates once for concurrent 401s and replays the original body with the new token", async () => {
    const pending = deferred();
    const ready = deferred<void>();
    fetcher.mockImplementation(async (url, init) => {
      if (url.endsWith("/auth/refresh")) {
        ready.resolve();
        return pending.promise;
      }
      if (bearer(init) === "Bearer test-access") return unauthorized();
      return Response.json(url.endsWith("/overview") ? overview : { user: member });
    });
    const reads = Promise.all([
      adminApi.request("adminOverview"),
      adminApi.request("updateUserStatus", { path: { id: member.id }, body: { status: "active" } }),
    ]);
    await ready.promise;
    pending.resolve(Response.json(rotated));
    await expect(reads).resolves.toEqual([overview, { user: member }]);
    expect(calls).toHaveLength(5);
    const refresh = calls.filter(([url]) => url === "/api/v1/auth/refresh");
    expect(refresh).toHaveLength(1);
    expect(refresh[0]![1].body).toBe(JSON.stringify({ refresh_token: session.refresh_token }));
    expect(bearer(refresh[0]![1])).toBeNull();
    const writes = calls.filter(([, init]) => init.method === "PATCH");
    expect(writes.map(([, init]) => bearer(init))).toEqual(["Bearer test-access", "Bearer new-access"]);
    expect(writes[0]![1].body).toEqual(writes[1]![1].body);
    expect(auth().session).toEqual(rotated);
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(rotated);
  });

  it("reuses a completed rotation when another old 401 arrives late", async () => {
    const late = deferred();
    fetcher.mockReturnValueOnce(late.promise).mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json(rotated)).mockResolvedValueOnce(Response.json(overview))
      .mockResolvedValueOnce(Response.json({ settings }));
    const first = adminApi.request("getSettings");
    await adminApi.request("adminOverview");
    late.resolve(unauthorized());
    await expect(first).resolves.toEqual({ settings });
    expect(calls.filter(([url]) => url.endsWith("/refresh"))).toHaveLength(1);
    expect(bearer(calls[4]![1])).toBe("Bearer new-access");
  });

  it.each(["second 401", "refresh failure", "malformed refresh"])("clears access on %s without a loop", async (kind) => {
    useAdminStore.setState({ users: [owner] });
    localStorage.setItem(storageKey, JSON.stringify(session));
    fetcher.mockResolvedValueOnce(unauthorized());
    if (kind === "second 401") fetcher.mockResolvedValueOnce(Response.json(rotated)).mockResolvedValueOnce(unauthorized());
    else fetcher.mockResolvedValueOnce(kind === "refresh failure" ? unauthorized() : Response.json({}));
    await expect(adminApi.request("getMe")).rejects.toMatchObject({ status: 401 });
    expect(auth()).toMatchObject({ phase: "guest", session: null, error: "登录已失效，请重新登录" });
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(admin().users).toEqual([]);
    await expect(adminApi.request("adminOverview")).rejects.toThrow("请先登录");
    expect(fetcher).toHaveBeenCalledTimes(kind === "second 401" ? 3 : 2);
  });

  it("never attaches access tokens to public requests or retries logout and refresh", async () => {
    fetcher.mockImplementation(async () => unauthorized());
    for (const name of ["refresh", "logout"] as const) {
      await expect(adminApi.request(name, { body: { refresh_token: "old" } })).rejects.toMatchObject({ status: 401 });
    }
    expect(calls.map(([url, init]) => [url, bearer(init)])).toEqual([
      ["/api/v1/auth/refresh", null], ["/api/v1/auth/logout", null],
    ]);
  });

  it("aborts a single waiter immediately without canceling refresh or replaying its request", async () => {
    const pending = deferred();
    const ready = deferred<void>();
    fetcher.mockImplementation(async (url, init) => {
      if (url.endsWith("/refresh")) {
        ready.resolve();
        return pending.promise;
      }
      return bearer(init) === "Bearer test-access" ? unauthorized() : Response.json(overview);
    });
    const controller = new AbortController();
    const canceled = adminApi.request("getMe", { signal: controller.signal });
    const other = adminApi.request("adminOverview");
    await ready.promise;
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    pending.resolve(Response.json(rotated));
    await expect(other).resolves.toEqual(overview);
    expect(calls.filter(([url]) => url.endsWith("/me"))).toHaveLength(1);
    expect(auth().session).toEqual(rotated);
  });

  it("passes through explicit cancellation and cleans up the request timeout", async () => {
    vi.useFakeTimers();
    fetcher.mockImplementation((_, { signal }) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    }));
    const controller = new AbortController();
    const pending = adminApi.request("getMe", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(adminApi.request("getMe", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const expired = expect(adminApi.request("getMe")).rejects.toThrow("连接超时");
    await vi.advanceTimersByTimeAsync(15_000);
    await expired;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("adminAuthStore · 权限与会话隔离", () => {
  it("allows only the two exact administrator roles", () => {
    expect(["owner", "admin"].every(isAdminRole)).toBe(true);
    expect([undefined, "", "root", "admin ", "Owner", "member"].some(isAdminRole)).toBe(false);
  });

  it.each(["owner", "admin"] as const)("logs in and restores %s from its own key with a single getMe", async (role) => {
    const user = { ...owner, role };
    const issued = { ...session, user };
    const updated = { ...user, display_name: "新名称" };
    localStorage.setItem("hjm-chat.session", "desktop");
    useAdminAuthStore.setState({ session: null, phase: "guest" });
    fetcher.mockResolvedValueOnce(Response.json(issued)).mockResolvedValueOnce(Response.json({ user: updated }));
    await auth().login(credentials);
    expect(auth()).toMatchObject({ session: issued, phase: "authenticated", error: "" });
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(issued);
    const fresh = await reloadAuth();
    expect(fresh()).toMatchObject({ phase: "restoring", session: issued });
    const first = fresh().restore();
    expect(fresh().restore()).toBe(first);
    await first;
    expect(fresh()).toMatchObject({ phase: "authenticated", session: { ...issued, user: updated } });
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({ ...issued, user: updated });
    expect(localStorage.getItem("hjm-chat.session")).toBe("desktop");
    expect(calls.map(([url, init]) => [url, bearer(init)])).toEqual([
      ["/api/v1/auth/login", null], ["/api/v1/auth/me", "Bearer test-access"],
    ]);
  });

  it("revokes a member's newly issued token without ever storing it, even if logout fails", async () => {
    useAdminAuthStore.setState({ session: null, phase: "guest" });
    const persist = vi.spyOn(Storage.prototype, "setItem");
    fetcher.mockResolvedValueOnce(Response.json({ ...session, user: member }))
      .mockRejectedValueOnce(new TypeError("offline"));
    await expect(auth().login(credentials)).rejects.toThrow(denied);
    expect(auth()).toMatchObject({ phase: "guest", session: null, error: denied });
    expect(persist).not.toHaveBeenCalled();
    expect(calls[1]).toMatchObject(["/api/v1/auth/logout", {
      method: "POST", body: JSON.stringify({ refresh_token: session.refresh_token }),
    }]);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it.each([
    [{ ...owner, role: "member" }, denied],
    [{ ...owner, status: "suspended" }, "封禁"],
    [{ ...owner, id: member.id }, "账号已变更"],
  ] as const)("rejects a changed identity, suspended user or member on restore · %s", async (user, message) => {
    localStorage.setItem(storageKey, JSON.stringify(session));
    useAdminAuthStore.setState({ phase: "restoring" });
    useAdminStore.setState({ users: [owner] });
    fetcher.mockResolvedValueOnce(Response.json({ user })).mockResolvedValueOnce(ok());
    await auth().restore();
    expect(auth()).toMatchObject({ phase: "guest", session: null });
    expect(auth().error).toContain(message);
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(admin().users).toEqual([]);
    expect(calls[1]![0]).toBe("/api/v1/auth/logout");
    expect(calls[1]![1].body).toBe(JSON.stringify({ refresh_token: session.refresh_token }));
  });

  it("logs out on getMe access denial instead of treating suspension as temporary downtime", async () => {
    fetcher.mockResolvedValueOnce(failure("suspended", 403)).mockResolvedValueOnce(ok());
    await auth().restore();
    expect(auth()).toMatchObject({ phase: "guest", session: null });
    expect(auth().error).toContain("封禁");
    expect(calls[1]![0]).toBe("/api/v1/auth/logout");
  });

  it("retains the session offline, blocks unverified requests and uses rotated tokens on a retry", async () => {
    localStorage.setItem(storageKey, JSON.stringify(session));
    useAdminAuthStore.setState({ phase: "restoring" });
    fetcher.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json(rotated)).mockResolvedValueOnce(Response.json({ user: owner }));
    await auth().restore();
    expect(auth()).toMatchObject({ phase: "unavailable", session });
    expect(auth().error).toContain("无法连接");
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(session);
    await expect(adminApi.request("adminOverview")).rejects.toThrow("请先登录");
    await auth().restore();
    expect(auth()).toMatchObject({ phase: "authenticated", session: rotated, error: "" });
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(rotated);
    expect(bearer(calls[3]![1])).toBe("Bearer new-access");
  });

  it("rejects role loss during refresh and revokes the rotated token without a replay", async () => {
    fetcher.mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json({ ...rotated, user: { ...owner, role: "member" } }))
      .mockResolvedValueOnce(ok());
    await expect(adminApi.request("adminOverview")).rejects.toMatchObject({ status: 401 });
    expect(auth()).toMatchObject({ phase: "guest", session: null, error: denied });
    expect(calls.map(([url]) => url)).toEqual([
      "/api/v1/admin/overview", "/api/v1/auth/refresh", "/api/v1/auth/logout",
    ]);
    expect(calls[2]![1].body).toBe(JSON.stringify({ refresh_token: rotated.refresh_token }));
  });

  it("works in memory with no localStorage and ignores updates for another user", async () => {
    vi.stubGlobal("localStorage", undefined);
    const fresh = await reloadAuth();
    await fresh().restore();
    expect(fresh().phase).toBe("guest");
    fetcher.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(ok());
    await fresh().login(credentials);
    fresh().updateCurrentUser(member);
    expect(fresh()).toMatchObject({ session, phase: "authenticated" });
    await fresh().logout();
    expect(fresh()).toMatchObject({ session: null, phase: "guest" });
  });

  it.each(["{", JSON.stringify({ user: owner })])("discards a corrupt local session · %s", async (raw) => {
    localStorage.setItem(storageKey, raw);
    const fresh = await reloadAuth();
    await fresh().restore();
    expect(fresh()).toMatchObject({ session: null, phase: "guest" });
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("clears data before remote logout completes and ignores a late logout failure after login", async () => {
    const pending = deferred();
    localStorage.setItem(storageKey, JSON.stringify(session));
    useAdminStore.setState({ users: [owner], lastCreatedInvite: invite.code });
    fetcher.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json(rotated));
    const signingOut = auth().logout();
    expect(auth()).toMatchObject({ session: null, phase: "guest" });
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(admin()).toMatchObject({ users: [], lastCreatedInvite: null });
    expect(calls[0]![0]).toBe("/api/v1/auth/logout");
    await auth().login(credentials);
    pending.resolve(unauthorized());
    await signingOut;
    expect(auth()).toMatchObject({ session: rotated, phase: "authenticated", error: "" });
  });

  it("does not replay a stale request under a new login, even for the same user", async () => {
    const old = deferred();
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(ok()).mockResolvedValueOnce(Response.json(rotated));
    const request = adminApi.request("assignUserChatNo", { path: { id: owner.id }, body: { chat_no: "88888" } });
    await auth().logout();
    await auth().login(credentials);
    old.resolve(unauthorized());
    await expect(request).rejects.toThrow("登录状态已变更");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(auth().session).toEqual(rotated);
  });

  it("does not resurrect an in-flight login or refresh after logout", async () => {
    const login = deferred();
    const refresh = deferred();
    const ready = deferred<void>();
    useAdminAuthStore.setState({ session: null, phase: "guest" });
    fetcher.mockReturnValueOnce(login.promise).mockResolvedValueOnce(ok());
    const signingIn = auth().login(credentials);
    await auth().logout();
    login.resolve(Response.json(session));
    await signingIn;
    expect(auth()).toMatchObject({ session: null, phase: "guest" });
    expect(calls[1]![0]).toBe("/api/v1/auth/logout");

    useAdminAuthStore.setState({ session, phase: "restoring" });
    fetcher.mockResolvedValueOnce(unauthorized()).mockImplementationOnce(() => {
      ready.resolve();
      return refresh.promise;
    }).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok());
    const restoring = auth().restore();
    await ready.promise;
    await auth().logout();
    refresh.resolve(Response.json(rotated));
    await restoring;
    expect(auth()).toMatchObject({ session: null, phase: "guest", error: "" });
    expect(calls.at(-1)).toMatchObject(["/api/v1/auth/logout", {
      body: JSON.stringify({ refresh_token: rotated.refresh_token }),
    }]);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });
});

describe("adminStore · 概览、用户与注册设置", () => {
  it("loads overview and settings concurrently and only commits the latest complete pair", async () => {
    const oldStats = deferred();
    const oldSettings = deferred();
    fetcher.mockReturnValueOnce(oldStats.promise).mockReturnValueOnce(oldSettings.promise);
    const first = admin().loadOverview();
    expect(admin()).toMatchObject({ overview: null, settings: null, overviewLoading: true, overviewError: "" });
    expect(calls.map(([url]) => url)).toEqual(["/api/v1/admin/overview", "/api/v1/admin/settings"]);
    mockOverview();
    await admin().loadOverview();
    expect(calls.slice(0, 2).every(([, init]) => init.signal?.aborted)).toBe(true);
    oldStats.resolve(Response.json({ ...overview, user_count: 99 }));
    oldSettings.resolve(failure("db_unavailable", 503));
    await first;
    expect(admin()).toMatchObject({ overview, settings, overviewLoading: false, overviewError: "" });
  });

  it("preserves the last complete overview if one endpoint fails and stops its sibling", async () => {
    useAdminStore.setState({ overview, settings });
    const pending = deferred();
    fetcher.mockResolvedValueOnce(failure("db_unavailable", 503)).mockReturnValueOnce(pending.promise);
    await admin().loadOverview();
    expect(admin()).toMatchObject({ overview, settings, overviewLoading: false });
    expect(admin().overviewError).toContain("数据库");
    expect(calls[1]![1].signal?.aborted).toBe(true);
    pending.resolve(Response.json({ settings }));
  });

  it("patches the nested registration mode and refreshes overview and settings", async () => {
    const next = { registration_mode: { mode: "invite_only" } } as const;
    fetcher.mockResolvedValueOnce(Response.json({ settings: next }));
    mockOverview(next);
    await admin().updateRegistrationMode("invite_only");
    expect(calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ["/api/v1/admin/settings", "PATCH", JSON.stringify(next)],
      ["/api/v1/admin/overview", "GET", undefined],
      ["/api/v1/admin/settings", "GET", undefined],
    ]);
    expect(admin()).toMatchObject({ settings: next, overview, overviewLoading: false, overviewError: "" });
  });

  it("omits blank user filters, retains filters on paging and resets offsets when filters change", async () => {
    fetcher.mockImplementation(async () => Response.json({ users: [member], total: 52 }));
    await admin().loadUsers({ q: "   ", status: "" });
    expect(admin()).toMatchObject({
      users: [member], usersTotal: 52, usersQuery: "", usersStatus: "", usersLimit: 20, usersOffset: 0,
      usersLoading: false, usersError: "",
    });
    await admin().loadUsers({ q: " 张 & ", status: "active", limit: 10 });
    await admin().loadUsers({ offset: 20 });
    expect(admin()).toMatchObject({ usersOffset: 20, usersLimit: 10, usersStatus: "active", usersQuery: "张 &" });
    await admin().loadUsers({ q: "", status: "" });
    expect(calls.map(([url]) => url)).toEqual([
      "/api/v1/admin/users?limit=20&offset=0",
      "/api/v1/admin/users?q=%E5%BC%A0+%26&status=active&limit=10&offset=0",
      "/api/v1/admin/users?q=%E5%BC%A0+%26&status=active&limit=10&offset=20",
      "/api/v1/admin/users?limit=10&offset=0",
    ]);
  });

  it("ignores stale pages even if the transport resolves after cancellation", async () => {
    const first = deferred();
    const second = deferred();
    fetcher.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const old = admin().loadUsers({ offset: 0 });
    const latest = admin().loadUsers({ offset: 20 });
    expect(calls[0]![1].signal?.aborted).toBe(true);
    expect(admin()).toMatchObject({ usersLoading: true, usersOffset: 20, usersError: "" });
    second.resolve(Response.json({ users: [member], total: 21 }));
    await latest;
    first.resolve(Response.json({ users: [owner], total: 1 }));
    await old;
    expect(admin()).toMatchObject({ usersLoading: false, users: [member], usersTotal: 21, usersOffset: 20, usersError: "" });
  });

  it("does not clear a newer page's loading flag when an older request fails", async () => {
    const first = deferred();
    const second = deferred();
    fetcher.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const old = admin().loadUsers();
    const latest = admin().loadUsers({ offset: 20 });
    first.resolve(failure("forbidden", 403));
    await old;
    expect(admin()).toMatchObject({ usersLoading: true, usersError: "" });
    second.resolve(Response.json({ users: [], total: 0 }));
    await latest;
    expect(admin()).toMatchObject({ usersLoading: false, users: [], usersTotal: 0, usersError: "" });
  });

  it.each(["suspended", "active"] as const)("updates only the targeted row to %s and refreshes counts", async (status) => {
    const updated = { ...member, status };
    useAdminStore.setState({ users: [owner, { ...member, status: status === "active" ? "suspended" : "active" }] });
    fetcher.mockResolvedValueOnce(Response.json({ user: updated }));
    mockOverview();
    await admin().setUserStatus(member.id, status);
    expect(calls[0]).toMatchObject(["/api/v1/admin/users/" + member.id + "/status", {
      method: "PATCH", body: JSON.stringify({ status }),
    }]);
    expect(admin().users).toEqual([owner, updated]);
    expect(auth().session).toEqual(session);
    await vi.waitFor(() => expect(admin()).toMatchObject({ overview, settings, overviewLoading: false }));
  });

  it("persists a self-assigned HJM number and leaves the session untouched for another user", async () => {
    useAdminStore.setState({ users: [owner, member] });
    const updatedOwner = { ...owner, chat_no: "888888" };
    const updatedMember = { ...member, chat_no: "999999" };
    fetcher.mockResolvedValueOnce(Response.json({ user: updatedOwner }))
      .mockResolvedValueOnce(Response.json({ user: updatedMember }));
    await admin().assignUserChatNo(owner.id, " 888888 ");
    await admin().assignUserChatNo(member.id, "999999");
    expect(calls[0]).toMatchObject(["/api/v1/admin/users/" + owner.id + "/chat-no", {
      method: "PATCH", body: JSON.stringify({ chat_no: updatedOwner.chat_no }),
    }]);
    expect(admin().users).toEqual([updatedOwner, updatedMember]);
    expect(auth().session).toEqual({ ...session, user: updatedOwner });
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(auth().session);
  });

  it("leaves rows and session intact on a conflict and clears the error on retry", async () => {
    useAdminStore.setState({ users: [owner] });
    fetcher.mockResolvedValueOnce(failure("conflict", 409)).mockResolvedValueOnce(Response.json({ user: owner }));
    await expect(admin().assignUserChatNo(owner.id, "88888")).rejects.toMatchObject({ status: 409 });
    expect(admin().usersError).toContain("已存在");
    expect(admin().users).toEqual([owner]);
    expect(auth().session).toEqual(session);
    await admin().assignUserChatNo(owner.id, owner.chat_no);
    expect(admin().usersError).toBe("");
  });
});

describe("adminStore · 邀请码、Agent、审计与重置", () => {
  it("creates an invite, retains its code and reloads the first page and overview", async () => {
    const body = { max_uses: 3, expires_at: "2027-01-01T00:00:00Z" };
    const created = { ...invite, ...body };
    fetcher.mockResolvedValueOnce(Response.json({ invites: [], total: 20 }))
      .mockResolvedValueOnce(Response.json({ invite: created }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ invites: [created], total: 21 }));
    mockOverview();
    await admin().loadInvites(20);
    expect(admin()).toMatchObject({ invites: [], invitesOffset: 20, invitesTotal: 20, lastCreatedInvite: null });
    await admin().createInvite(body);
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      ["/api/v1/admin/invites?limit=20&offset=20", "GET"],
      ["/api/v1/admin/invites", "POST"],
      ["/api/v1/admin/invites?limit=20&offset=0", "GET"],
      ["/api/v1/admin/overview", "GET"],
      ["/api/v1/admin/settings", "GET"],
    ]);
    expect(calls[1]![1].body).toBe(JSON.stringify(body));
    expect(admin()).toMatchObject({
      invites: [created], invitesTotal: 21, invitesOffset: 0, invitesLimit: 20,
      invitesLoading: false, invitesError: "", lastCreatedInvite: created.code, overview, settings,
    });
  });

  it("filters Agents, clears blank status and revokes without an invented payload", async () => {
    const revoked = { ...agent, status: "revoked" };
    fetcher.mockResolvedValueOnce(Response.json({ agents: [], total: 0 }))
      .mockResolvedValueOnce(Response.json({ agents: [agent], total: 1 }))
      .mockResolvedValueOnce(Response.json({ agent: revoked }));
    mockOverview();
    await admin().loadAgents({ status: "disabled", offset: 40 });
    expect(admin()).toMatchObject({ agentsOffset: 40, agentsStatus: "disabled", agentsTotal: 0 });
    await admin().loadAgents({ status: "" });
    expect(admin()).toMatchObject({ agents: [agent], agentsOffset: 0, agentsLimit: 20, agentsStatus: "", agentsTotal: 1 });
    await admin().revokeAgent(agent.id);
    expect(calls.slice(0, 3).map(([url, init]) => [url, init.method, init.body])).toEqual([
      ["/api/v1/admin/agents?status=disabled&limit=20&offset=40", "GET", undefined],
      ["/api/v1/admin/agents?limit=20&offset=0", "GET", undefined],
      ["/api/v1/admin/agents/" + agent.id + "/revoke", "POST", undefined],
    ]);
    expect(admin()).toMatchObject({ agents: [revoked], agentsLoading: false, agentsError: "" });
    await vi.waitFor(() => expect(admin()).toMatchObject({ overview, settings, overviewLoading: false }));
  });

  it("trims audit filters, validates actor_id locally and omits blank query keys", async () => {
    fetcher.mockImplementation(async () => Response.json({ logs: [log], total: 25 }));
    await admin().loadAuditLogs({ actorId: "wrong-id", action: log.action });
    expect(admin().auditError).toContain("UUID");
    expect(admin().auditLoading).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    await admin().loadAuditLogs({ actorId: " " + owner.id + " ", action: " " + log.action + " ", offset: 20 });
    expect(admin()).toMatchObject({
      auditActorId: owner.id, auditAction: log.action, auditOffset: 20, auditLimit: 20, auditLogs: [log],
      auditTotal: 25, auditLoading: false, auditError: "",
    });
    await admin().loadAuditLogs({ actorId: "", action: "  " });
    expect(calls.map(([url]) => url)).toEqual([
      "/api/v1/admin/audit-logs?actor_id=" + owner.id + "&action=" + log.action + "&limit=20&offset=20",
      "/api/v1/admin/audit-logs?limit=20&offset=0",
    ]);
  });

  it("isolates simultaneous page errors and clears them on successful empty responses", async () => {
    fetcher.mockImplementation(async () => failure("rate_limited", 429));
    await Promise.all([admin().loadUsers(), admin().loadInvites(), admin().loadAgents(), admin().loadAuditLogs()]);
    for (const key of ["usersError", "invitesError", "agentsError", "auditError"] as const) {
      expect(admin()[key]).toContain("频繁");
    }
    fetcher.mockResolvedValueOnce(Response.json({ agents: [], total: 0 }));
    await admin().loadAgents();
    expect(admin()).toMatchObject({ agents: [], agentsTotal: 0, agentsError: "", agentsLoading: false });
    expect(admin().invitesError).toContain("频繁");
  });

  it("aborts all 11 in-flight operations and rejects late results after reset", async () => {
    const pending = Array.from({ length: 11 }, () => deferred());
    for (const item of pending) fetcher.mockReturnValueOnce(item.promise);
    useAdminStore.setState({
      users: [owner], overview, settings, invites: [invite], lastCreatedInvite: invite.code, agents: [agent],
      auditLogs: [log],
    });
    const operations = Promise.all([
      admin().loadOverview(), admin().loadUsers({ q: "owner", limit: 5 }), admin().loadInvites(20),
      admin().loadAgents({ status: "revoked" }), admin().loadAuditLogs({ actorId: owner.id }),
      admin().setUserStatus(member.id, "suspended"), admin().assignUserChatNo(owner.id, "99999"),
      admin().createInvite({}), admin().revokeAgent(agent.id), admin().updateRegistrationMode("invite_only"),
    ]);
    expect(calls).toHaveLength(11);
    expect(admin()).toMatchObject({
      overviewLoading: true, usersLoading: true, invitesLoading: true, agentsLoading: true, auditLoading: true,
    });
    admin().reset();
    expect(calls.every(([, init]) => init.signal?.aborted)).toBe(true);
    expect(admin()).toEqual(useAdminStore.getInitialState());
    for (const item of pending) item.resolve(unauthorized());
    await operations;
    expect(admin()).toEqual(useAdminStore.getInitialState());
    expect(auth().session).toEqual(session);
    expect(fetcher).toHaveBeenCalledTimes(11);
  });
});

describe("adminStore · 写入响应顺序与账号边界", () => {
  it("keeps the store reset after an administrator suspends their own account", async () => {
    useAdminStore.setState({ users: [owner], overview, settings });
    fetcher.mockResolvedValueOnce(Response.json({ user: { ...owner, status: "suspended" } }))
      .mockResolvedValueOnce(ok());
    await admin().setUserStatus(owner.id, "suspended");
    expect(auth()).toMatchObject({ phase: "guest", session: null });
    expect(auth().error).toContain("封禁");
    expect(admin()).toEqual(useAdminStore.getInitialState());
    expect(calls.map(([url]) => url)).toEqual([
      "/api/v1/admin/users/" + owner.id + "/status", "/api/v1/auth/logout",
    ]);
  });

  it("rejects a response for a different user without changing the current administrator", async () => {
    useAdminStore.setState({ users: [owner, member] });
    fetcher.mockResolvedValueOnce(Response.json({ user: { ...owner, chat_no: "77777" } }));
    await expect(admin().assignUserChatNo(member.id, "77777")).rejects.toThrow("用户");
    expect(auth().session).toEqual(session);
    expect(admin().users).toEqual([owner, member]);
  });

  it("does not roll back a newer self-assignment when its predecessor resolves last", async () => {
    const first = deferred();
    const updated = { ...owner, chat_no: "99999", updated_at: "2026-12-30T00:00:03Z" };
    useAdminStore.setState({ users: [owner] });
    fetcher.mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ user: updated }));
    const older = admin().assignUserChatNo(owner.id, "88888");
    await admin().assignUserChatNo(owner.id, updated.chat_no);
    first.resolve(Response.json({ user: { ...owner, chat_no: "88888", updated_at: "2026-12-30T00:00:01Z" } }));
    await older;
    expect(admin().users).toEqual([updated]);
    expect(auth().session?.user).toEqual(updated);
    expect(JSON.parse(localStorage.getItem(storageKey)!).user).toEqual(updated);
  });

  it("refreshes a page requested before a write so late list data cannot undo it", async () => {
    const old = deferred();
    const updated = { ...member, chat_no: "66666" };
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(Response.json({ user: updated }))
      .mockResolvedValueOnce(Response.json({ users: [updated], total: 1 }));
    const loading = admin().loadUsers({ q: "member" });
    await admin().assignUserChatNo(member.id, updated.chat_no);
    expect(calls[0]![1].signal?.aborted).toBe(true);
    expect(calls[2]![0]).toBe(calls[0]![0]);
    old.resolve(Response.json({ users: [member], total: 1 }));
    await loading;
    await vi.waitFor(() => expect(admin()).toMatchObject({ users: [updated], usersLoading: false }));
  });
});

describe("异常恢复边界", () => {
  it("allows login, use and logout when storage operations throw", async () => {
    const denyStorage = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(denyStorage);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(denyStorage);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(denyStorage);
    const fresh = await reloadAuth();
    await fresh().restore();
    expect(fresh().phase).toBe("guest");
    fetcher.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(ok());
    await fresh().login(credentials);
    expect(fresh()).toMatchObject({ phase: "authenticated", session });
    await fresh().logout();
    expect(fresh()).toMatchObject({ phase: "guest", session: null });
  });

  it("clears all governance state when the shared refresh fails during concurrent page loads", async () => {
    useAdminStore.setState({ overview, settings, users: [owner], lastCreatedInvite: invite.code });
    localStorage.setItem(storageKey, JSON.stringify(session));
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith("/refresh")) throw new TypeError("offline");
      return unauthorized();
    });
    await Promise.all([admin().loadUsers(), admin().loadOverview(), admin().loadInvites()]);
    expect(calls.filter(([url]) => url.endsWith("/refresh"))).toHaveLength(1);
    expect(auth()).toMatchObject({ phase: "guest", session: null, error: "登录已失效，请重新登录" });
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(admin()).toEqual(useAdminStore.getInitialState());
  });

  it("does not display an old result under new filters or a different page on failure", async () => {
    useAdminStore.setState({
      users: [member], usersTotal: 1, agents: [agent], agentsTotal: 1,
      auditLogs: [log], auditTotal: 1, invites: [invite], invitesTotal: 21,
    });
    fetcher.mockImplementation(async () => failure("rate_limited", 429));
    await Promise.all([
      admin().loadUsers({ q: "another" }), admin().loadAgents({ status: "revoked" }),
      admin().loadAuditLogs({ actorId: "invalid" }), admin().loadInvites(20),
    ]);
    expect(admin()).toMatchObject({
      usersQuery: "another", users: [], usersTotal: 0, agentsStatus: "revoked", agents: [], agentsTotal: 0,
      auditLogs: [], auditTotal: 0, invites: [], invitesOffset: 20,
    });
    expect(admin().auditError).toContain("UUID");
    expect(admin().usersError).toContain("频繁");
  });

  it("keeps the last successful row when retrying the same query fails", async () => {
    useAdminStore.setState({ users: [member], usersTotal: 1, usersQuery: "member" });
    fetcher.mockRejectedValueOnce(new TypeError("offline"));
    await admin().loadUsers();
    expect(admin()).toMatchObject({ users: [member], usersQuery: "member", usersTotal: 1, usersLoading: false });
    expect(admin().usersError).toContain("无法连接");
  });

  it("does not revoke or update an unexpected Agent from a mismatched response", async () => {
    const other = { ...agent, id: member.id, handle: "second-agent" };
    useAdminStore.setState({ agents: [agent, other] });
    fetcher.mockResolvedValueOnce(Response.json({ agent: { ...other, status: "revoked" } }));
    await expect(admin().revokeAgent(agent.id)).rejects.toThrow("Agent");
    expect(admin().agents).toEqual([agent, other]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
