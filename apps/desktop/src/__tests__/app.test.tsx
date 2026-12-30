import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { type AuthResponse } from "@hjm/protocol";
import { HttpClient } from "../api/httpClient";
import { useAuthStore } from "../stores/authStore";
import { socket } from "../stores/chatStore";
import { useAppearanceStore } from "../lib/appearance";
import {
  getResolvedSystemTheme, isTauri, onSystemThemeChange,
  readThemePreference, saveThemePreference, setWindowTitle,
} from "../lib/platform";

const nativeSetTitle = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: nativeSetTitle }),
}));

function mockSystemTheme(dark: boolean) {
  const media = Object.assign(new EventTarget(), { matches: dark });
  vi.stubGlobal("matchMedia", vi.fn(() => media));
  return (matches: boolean) => {
    media.matches = matches;
    media.dispatchEvent(Object.assign(new Event("change"), { matches }));
  };
}

beforeEach(() => {
  nativeSetTitle.mockReset();
  window.localStorage.clear();
  useAuthStore.setState({ session: null, phase: "restoring", error: "" });
  useAppearanceStore.setState({ preference: "system" });
});
afterEach(() => vi.useRealTimers());

describe("platform bridge", () => {
  it("works in browsers without native APIs, storage or matchMedia", async () => {
    vi.stubGlobal("matchMedia", undefined);
    vi.stubGlobal("localStorage", undefined);
    expect(isTauri()).toBe(false);
    expect(getResolvedSystemTheme()).toBe("light");
    expect(() => onSystemThemeChange(vi.fn())()).not.toThrow();
    expect(readThemePreference()).toBe("system");
    expect(() => saveThemePreference("dark")).not.toThrow();
    await setWindowTitle("Browser");
    expect(document.title).toBe("Browser");
    expect(nativeSetTitle).not.toHaveBeenCalled();
  });

  it("subscribes to the system appearance and detaches cleanly", () => {
    const change = mockSystemTheme(true);
    const listener = vi.fn();
    const stop = onSystemThemeChange(listener);
    expect(getResolvedSystemTheme()).toBe("dark");
    change(false);
    expect(listener).toHaveBeenCalledWith("light");
    stop();
    change(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("uses the native bridge only in Tauri and tolerates a rejected title update", async () => {
    vi.stubGlobal("isTauri", true);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    nativeSetTitle.mockRejectedValueOnce(new Error("window already closed"));
    await expect(setWindowTitle("HJM·CHAT")).resolves.toBeUndefined();
    expect(nativeSetTitle).toHaveBeenCalledWith("HJM·CHAT");
    expect(warning).toHaveBeenCalledOnce();
  });
});

describe("startup shell", () => {
  it("starts on the Web login form with an idle probe and no implicit HTTP request", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(screen.getByRole("heading", { name: "登录 HJM·CHAT" })).toBeVisible();
    expect(screen.getByLabelText("HJM 号或邮箱")).toBeVisible();
    expect(screen.getByLabelText("密码")).toHaveAttribute("type", "password");
    expect(document.querySelector("[data-runtime='web'] [data-tauri-drag-region]")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("尚未检测");
    expect(screen.getByTitle("GET /api/v1/healthz")).toBeVisible();
    expect(document.title).toBe("HJM·CHAT");
    expect(document.getElementById("sidebar")).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("follows System, honors manual overrides, and resumes following after switching back", async () => {
    const user = userEvent.setup();
    const change = mockSystemTheme(false);
    render(<App />);
    const theme = () => document.documentElement.dataset.theme;
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
    expect(theme()).toBe("light");
    act(() => change(true));
    expect(theme()).toBe("dark");
    await user.click(screen.getByRole("radio", { name: "Light" }));
    expect(theme()).toBe("light");
    expect(readThemePreference()).toBe("light");
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    act(() => change(false));
    expect(theme()).toBe("dark");
    expect(readThemePreference()).toBe("dark");
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
    expect(theme()).toBe("light");
  });

  it("ships both complete palettes and the prescribed geometry", () => {
    const spec = readFileSync("../../docs/DESIGN_SYSTEM.md", "utf8");
    const css = readFileSync("src/styles/tokens.css", "utf8");
    const palettes = [...spec.matchAll(/:root\[data-theme="(?:light|dark)"\] \{[^}]+\}/g)];
    expect(palettes).toHaveLength(2);
    for (const [palette] of palettes) expect(css).toContain(palette);
    for (const value of [
      "--radius-sm: 8px", "--radius-md: 11px", "--radius-lg: 12px",
      "--ease-spring: cubic-bezier(0.22, 1, 0.36, 1)",
    ]) expect(css).toContain(value);
  });
});

describe("health probe", () => {
  const button = () => within(screen.getByRole("region", { name: "服务连接" })).getByRole("button");
  const healthy = () => Response.json({ status: "ok", db: "ok" });

  it("locks out duplicate clicks, checks the real path and renders a validated response", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("正在检测");
    fireEvent.click(button());
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("/api/v1/healthz", expect.objectContaining({ cache: "no-store" }));
    finish(healthy());
    await screen.findByText("服务与数据库正常");
    expect(button()).toBeEnabled();
  });

  it("identifies a 503 database failure and recovers on retry", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      error: { code: "db_unavailable", message: "Database unavailable" },
    }, { status: 503 })).mockResolvedValueOnce(healthy());
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    fireEvent.click(button());
    await screen.findByText("数据库暂不可用");
    fireEvent.click(button());
    await screen.findByText("服务与数据库正常");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects an invalid success and retries an interrupted connection when online", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: "ok" }))
      .mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(healthy());
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    fireEvent.click(button());
    await screen.findByText("服务响应格式异常");
    fireEvent.click(button());
    await screen.findByText(/无法连接服务/);
    fireEvent(window, new Event("online"));
    await screen.findByText("服务与数据库正常");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("cancels a pending probe on timeout or unmount", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    vi.stubGlobal("fetch", vi.fn((_url: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }));
    const view = render(<App />);
    fireEvent.click(button());
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole("status")).toHaveTextContent("连接超时");
    fireEvent.click(button());
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  it("targets the configured cloud server directly in the native shell", async () => {
    vi.stubGlobal("isTauri", true);
    const fetch = vi.fn().mockResolvedValue(healthy());
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(document.querySelector("[data-runtime='tauri'] .titlebar")).toBeInTheDocument();
    fireEvent.click(button());
    await screen.findByText("服务与数据库正常");
    expect(fetch).toHaveBeenCalledWith("https://chat.sunwell.best/api/v1/healthz", expect.any(Object));
    await waitFor(() => expect(nativeSetTitle).toHaveBeenCalledWith("HJM·CHAT"));
  });
});

const session: AuthResponse = {
  user: {
    id: "00000000-0000-4000-8000-000000000001", chat_no: "100001", username: "chat_test", email: "user@example.invalid",
    display_name: "Test", avatar_url: "", role: "member", status: "active",
    created_at: "2026-12-29T14:50:00Z", updated_at: "2026-12-29T14:50:00Z",
  },
  access_token: "example-access", refresh_token: "example-refresh", expires_at: "2026-12-29T15:50:00Z",
};

describe("account and workspace", () => {
  it("submits an optional invite, persists the session and opens all panes without admin access", async () => {
    const user = userEvent.setup();
    vi.spyOn(socket, "connect").mockImplementation(() => {});
    const room = {
      id: crypto.randomUUID(), kind: "group", title: "周会", direct_key: null, avatar_url: "",
      created_by: session.user.id, last_seq: 0, last_message_at: null,
      created_at: session.user.created_at, updated_at: session.user.updated_at, members: [],
    };
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("register")) return Response.json(session, { status: 201 });
      if (url.endsWith("conversations")) return Response.json({ conversations: [room] });
      if (url.endsWith("friends")) return Response.json({ friends: [] });
      if (url.endsWith("requests")) return Response.json({ requests: [] });
      if (url.endsWith("agents")) return Response.json({ agents: [] });
      if (url.endsWith("sessions")) return Response.json({ sessions: [] });
      if (url.includes("messages")) return Response.json({ messages: [], has_more: false });
      if (url.endsWith("logout")) return Response.json({ ok: true });
      throw new Error("Unexpected URL " + url);
    });
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    await user.click(screen.getByText("注册账号"));
    expect(screen.queryByPlaceholderText("输入邀请码")).toBeNull();
    await user.click(screen.getByText("使用邀请码"));
    await user.type(screen.getByLabelText("昵称"), session.user.display_name);
    await user.type(screen.getByLabelText("邮箱"), session.user.email);
    await user.type(screen.getByLabelText("密码"), "my-example");
    await user.type(screen.getByLabelText("邀请码"), "INV-01");
    await user.click(screen.getByRole("button", { name: "注册并领取 HJM 号" }));
    expect(await screen.findByRole("dialog", { name: "你的专属 HJM 号" })).toBeVisible();
    expect(screen.getByLabelText("你的 HJM 号 " + session.user.chat_no)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "开始聊天" }));
    await screen.findByText("还没有消息");
    expect(fetch).toHaveBeenCalledWith("/api/v1/auth/register",
      expect.objectContaining({ body: expect.stringContaining('"invite_code":"INV-01"') }));
    expect(JSON.parse(localStorage.getItem("hjm-chat.session") ?? "null")).toEqual(session);
    for (const id of ["sidebar", "main", "inspector"]) expect(document.getElementById(id)).toBeVisible();
    expect(screen.queryByRole("button", { name: "治理后台" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Agent 中心" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByText("GET /api/v1/healthz")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    await user.click(screen.getByRole("button", { name: "退出登录" }));
    await screen.findByRole("heading", { name: "登录 HJM·CHAT" });
    expect(localStorage.getItem("hjm-chat.session")).toBeNull();
  });

  it("validates getMe once during restoration and tolerates blocked storage", async () => {
    const auth = useAuthStore.getState();
    vi.stubGlobal("localStorage", undefined);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(session))
      .mockResolvedValueOnce(Response.json({ user: { ...session.user, display_name: "最新昵称" } }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await auth.login({ identifier: session.user.email, password: "example" });
    useAuthStore.setState({ phase: "restoring" });
    await Promise.all([auth.restore(), auth.restore()]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[0]).toEqual("/api/v1/auth/me");
    expect(useAuthStore.getState().session?.user.display_name).toBe("最新昵称");
    await auth.logout();
    expect(useAuthStore.getState().session).toBeNull();
  });
});

describe("contract HTTP transport", () => {
  function client() {
    let current: AuthResponse | null = session;
    const rotate = vi.fn((next: AuthResponse | null) => { current = next; });
    return { http: new HttpClient({ read: () => current, rotate }), rotate };
  }
  const unauthorized = () => Response.json({ error: { code: "unauthorized", message: "expired" } }, { status: 401 });

  it("shares rotation between concurrent failures, encodes the query and replays each request once", async () => {
    const { http, rotate } = client();
    const next = { ...session, access_token: "updated", refresh_token: "rotated" };
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      const header = new Headers(options.headers).get("Authorization");
      if (url.endsWith("refresh")) {
        expect(header).toBeNull();
        expect(options.body).toBe(JSON.stringify({ refresh_token: session.refresh_token }));
        return Response.json(next);
      }
      if (header === "Bearer example-access") return unauthorized();
      expect(header).toBe("Bearer updated");
      return Response.json({ users: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const query = { q: "A + B" };
    await Promise.all([http.request("searchUsers", { query }), http.request("searchUsers", { query })]);
    expect(fetch.mock.calls.map(([url]) => url).filter((url) => url.endsWith("refresh"))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url === "/api/v1/users/search?q=A+%2B+B")).toHaveLength(4);
    expect(rotate).toHaveBeenCalledWith(next);
  });

  it("exits on a second unauthorized response without starting another rotation", async () => {
    const { http, rotate } = client();
    const next = { ...session, access_token: "updated", refresh_token: "rotated" };
    const fetch = vi.fn().mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(Response.json(next))
      .mockResolvedValueOnce(unauthorized());
    vi.stubGlobal("fetch", fetch);
    await expect(http.request("getMe")).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(rotate.mock.calls).toEqual([[next], [null]]);
  });

  it("does not restore a session that was cleared while refresh was in flight", async () => {
    const { http, rotate } = client();
    const next = { ...session, access_token: "updated", refresh_token: "rotated" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(next)));
    const refresh = http.renew(session.access_token);
    rotate(null);
    await expect(refresh).rejects.toMatchObject({ status: 401 });
    expect(rotate.mock.calls).toEqual([[null]]);
  });

  it("rejects malformed successes and displays a protocol error message", async () => {
    const { http } = client();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ user: {} }))
      .mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "无权访问" } }, { status: 403 })));
    await expect(http.request("getMe")).rejects.toThrow("服务响应格式异常");
    await expect(http.request("listAgents")).rejects.toThrow("无权访问");
  });

  it("clears the session if the refresh fails and never retries a login rejection", async () => {
    const { http, rotate } = client();
    const fetch = vi.fn(async () => unauthorized());
    vi.stubGlobal("fetch", fetch);
    await expect(http.request("getMe")).rejects.toThrow("重新登录");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rotate).toHaveBeenCalledWith(null);
    await expect(http.request("login", { body: { identifier: "test", password: "example" } })).rejects.toThrow("expired");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
