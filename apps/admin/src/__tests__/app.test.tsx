import { readFileSync } from "node:fs";
import { StrictMode } from "react";
import type { Agent, AuditLog, AuthResponse, InviteCode, User } from "@hjm/protocol";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { useAppearanceStore } from "../lib/appearance";
import { useAdminAuthStore } from "../stores/adminAuthStore";
import { useAdminStore } from "../stores/adminStore";

const now = "2026-12-30T10:00:00Z";
const owner: User = {
  id: "726aca1d-19e6-41a3-b921-23f8f71a8d2c", username: "chenyi", display_name: "陈一",
  email: "chenyi@example.com", role: "owner", status: "active", avatar_url: "", chat_no: "100001",
  created_at: now, updated_at: now,
};
const memberUser: User = {
  id: "a1b2c3d4-19e6-41a3-b921-23f8f71a8d2d", username: "linchuan", display_name: "林川",
  email: "linchuan@example.com", role: "member", status: "active", avatar_url: "", chat_no: "687482",
  created_at: now, updated_at: now,
};
const agentItem: Agent = {
  id: "b2c3d4e5-19e6-41a3-b921-23f8f71a8d2e", owner_user_id: owner.id, handle: "ops-agent",
  display_name: "运维助手", description: "巡检服务", avatar_url: "", mode: "reverse_ws",
  status: "active", capabilities: {}, token_prefix: "hjm_ag_demo", last_seen_at: now,
  created_at: now, updated_at: now,
};
const inviteItem: InviteCode = {
  code: "HJM-INV-2026", created_by: owner.id, max_uses: 5, used_count: 1,
  expires_at: null, created_at: now,
};
const auditItem: AuditLog = {
  id: 101, actor_kind: "human", actor_id: owner.id, action: "admin.user.chat_no",
  target_type: "user", target_id: memberUser.id,
  metadata: { previous_chat_no: "687482", chat_no: "888888" },
  ip_address: "127.0.0.1", created_at: now,
};

const session: AuthResponse = {
  user: owner,
  access_token: "test-access",
  refresh_token: "test-refresh",
  expires_at: now,
};

function mockAdminBackend() {
  let registrationMode: "open" | "invite_only" = "open";
  let users: User[] = [owner, memberUser];
  let invites: InviteCode[] = [inviteItem];
  let agents: Agent[] = [agentItem];

  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/v1/auth/login") && method === "POST") {
      return Response.json(session);
    }
    if (url.endsWith("/api/v1/auth/logout") && method === "POST") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/v1/auth/me")) {
      return Response.json({ user: owner });
    }
    if (url.endsWith("/api/v1/admin/overview")) {
      return Response.json({
        user_count: users.length, online_connections: 3, online_agents: 1, messages_today: 42,
      });
    }
    if (url.endsWith("/api/v1/admin/settings") && method === "GET") {
      return Response.json({ settings: { registration_mode: { mode: registrationMode } } });
    }
    if (url.endsWith("/api/v1/admin/settings") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { registration_mode: { mode: "open" | "invite_only" } };
      registrationMode = body.registration_mode.mode;
      return Response.json({ settings: { registration_mode: { mode: registrationMode } } });
    }
    if (url.includes("/api/v1/admin/users") && method === "GET") {
      return Response.json({ users, total: users.length });
    }
    if (url.endsWith("/chat-no") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { chat_no: string };
      const updated = { ...memberUser, chat_no: body.chat_no, updated_at: "2026-12-30T10:05:00Z" };
      users = users.map((u) => u.id === memberUser.id ? updated : u);
      return Response.json({ user: updated });
    }
    if (url.endsWith("/status") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { status: "active" | "suspended" };
      const updated = { ...memberUser, status: body.status, updated_at: "2026-12-30T10:06:00Z" };
      users = users.map((u) => u.id === memberUser.id ? updated : u);
      return Response.json({ user: updated });
    }
    if (url.includes("/api/v1/admin/invites") && method === "GET") {
      return Response.json({ invites, total: invites.length });
    }
    if (url.endsWith("/api/v1/admin/invites") && method === "POST") {
      const created: InviteCode = {
        code: "HJM-NEW-9999", created_by: owner.id, max_uses: 3, used_count: 0, expires_at: null, created_at: now,
      };
      invites = [created, ...invites];
      return Response.json({ invite: created }, { status: 201 });
    }
    if (url.includes("/api/v1/admin/agents") && method === "GET") {
      return Response.json({ agents, total: agents.length });
    }
    if (url.endsWith("/revoke") && method === "POST") {
      const revoked: Agent = { ...agentItem, status: "revoked" };
      agents = [revoked];
      return Response.json({ agent: revoked });
    }
    if (url.includes("/api/v1/admin/audit-logs") && method === "GET") {
      return Response.json({ logs: [auditItem], total: 1 });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

beforeEach(() => {
  localStorage.clear();
  useAppearanceStore.setState({ preference: "system" });
  useAdminStore.getState().reset();
  useAdminAuthStore.setState({ session: null, phase: "restoring", error: "" });
});

describe("独立管理后台 UI", () => {
  it("ships Studio Obsidian & Warm Alabaster semantic tokens aligned with DESIGN_SYSTEM.md", () => {
    const tokens = readFileSync("src/styles/tokens.css", "utf8");
    for (const marker of [
      "--bg-canvas: #121213",
      "--bg-canvas: #FFFFFF",
      "--bg-sidebar: #F5F4F1",
      "--accent: #F2F2F4",
      "--accent: #18181A",
    ]) {
      expect(tokens).toContain(marker);
    }
  });

  it("mounts, signs in to the full console, navigates across all sections, and returns to login on logout", async () => {
    const user = userEvent.setup();
    const fetcher = mockAdminBackend();
    render(<StrictMode><App /></StrictMode>);

    await user.type(screen.getByLabelText("账号"), "chenyi@example.com");
    await user.type(screen.getByLabelText("密码"), "test-password");
    await user.click(screen.getByRole("button", { name: "登录" }));

    // Overview KPIs and quick registration mode switch
    expect(await screen.findByText("42")).toBeVisible();
    expect(screen.getByText("陈一")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "仅限邀请" }));
    await waitFor(() => expect(screen.getByText("当前策略：仅限邀请注册")).toBeVisible());

    // Users page: assign vanity HJM number & two-step suspend
    await user.click(screen.getByRole("button", { name: /用户治理/ }));
    expect(await screen.findByText("林川")).toBeVisible();
    const vanityButtons = screen.getAllByRole("button", { name: "分配靓号" });
    await user.click(vanityButtons[1]!);
    const vanityInput = screen.getByLabelText("分配 HJM 号");
    await user.clear(vanityInput);
    await user.type(vanityInput, "888888");
    await user.click(screen.getByRole("button", { name: "确认分配" }));
    expect(await screen.findByText("888888")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "封禁" }));
    await user.click(screen.getByRole("button", { name: "确认封禁" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "解封" })).toBeVisible());

    // Invites page: generate new invite code
    await user.click(screen.getByRole("button", { name: "邀请码" }));
    expect(await screen.findByText("HJM-INV-2026")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "生成邀请码" }));
    expect(await screen.findByText("已签发新邀请码：")).toBeVisible();
    expect(screen.getAllByText("HJM-NEW-9999").length).toBeGreaterThanOrEqual(1);

    // Agents page: two-step revoke
    await user.click(screen.getByRole("button", { name: /Agent 治理/ }));
    expect(await screen.findByText("运维助手")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "吊销凭证" }));
    await user.click(screen.getByRole("button", { name: "确认吊销" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "吊销凭证" })).toBeNull());

    // Audit Logs page: expand JSON metadata
    await user.click(screen.getByRole("button", { name: "审计日志" }));
    expect(await screen.findByText("admin.user.chat_no")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "查看详情" }));
    expect(await screen.findByText(/"previous_chat_no": "687482"/)).toBeVisible();

    // Settings page
    await user.click(screen.getByRole("button", { name: "系统配置" }));
    expect(await screen.findByText("治理与安全基线")).toBeVisible();
    expect(within(screen.getByRole("radiogroup", { name: "注册模式" })).getByRole("radio", { name: /仅限邀请/ }))
      .toHaveAttribute("aria-checked", "true");

    // Logout
    await user.click(screen.getByRole("button", { name: "退出登录" }));
    expect(await screen.findByLabelText("密码")).toHaveValue("");
    expect(fetcher.mock.calls.some(([u]) => String(u).endsWith("/api/v1/auth/logout"))).toBe(true);
  });

  it("shows an offline error without displaying cached user information and can retry", async () => {
    const user = userEvent.setup();
    useAdminAuthStore.setState({ session });
    let online = false;
    const fetcher = vi.fn(async (url: string) => {
      if (!online) throw new Error("offline");
      if (url.endsWith("/api/v1/auth/me")) return Response.json({ user: owner });
      if (url.endsWith("/api/v1/admin/overview")) {
        return Response.json({ user_count: 2, online_connections: 1, online_agents: 0, messages_today: 5 });
      }
      if (url.endsWith("/api/v1/admin/settings")) {
        return Response.json({ settings: { registration_mode: { mode: "open" } } });
      }
      if (url.includes("/api/v1/admin/audit-logs")) {
        return Response.json({ logs: [], total: 0 });
      }
      throw new Error("Unexpected " + url);
    });
    vi.stubGlobal("fetch", fetcher);
    render(<StrictMode><App /></StrictMode>);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接");
    expect(screen.queryByText(/陈一/)).not.toBeInTheDocument();
    online = true;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("陈一")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("follows system theme changes, respects a manual choice and unsubscribes on unmount", async () => {
    const user = userEvent.setup();
    const media = Object.assign(new EventTarget(), { matches: true });
    const remove = vi.spyOn(media, "removeEventListener");
    vi.stubGlobal("matchMedia", () => media);
    const { unmount } = render(<App />);
    const root = document.documentElement;
    expect(root.dataset.theme).toBe("dark");
    act(() => {
      media.matches = false;
      media.dispatchEvent(new Event("change"));
    });
    expect(root.dataset.theme).toBe("light");
    await user.click(screen.getByRole("radio", { name: "浅色" }));
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    });
    expect(root.dataset.theme).toBe("light");
    expect(localStorage.getItem("hjm-admin.theme")).toBe("light");
    await user.click(screen.getByRole("radio", { name: "跟随系统" }));
    expect(root.dataset.theme).toBe("dark");
    expect(localStorage.getItem("hjm-admin.theme")).toBe("system");
    unmount();
    expect(remove).toHaveBeenCalledWith("change", expect.any(Function));
  });

  it("allows manual theme changes with storage and matchMedia unavailable", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("localStorage", undefined);
    vi.stubGlobal("matchMedia", undefined);
    render(<App />);
    expect(document.documentElement.dataset.theme).toBe("light");
    await user.click(screen.getByRole("radio", { name: "深色" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
