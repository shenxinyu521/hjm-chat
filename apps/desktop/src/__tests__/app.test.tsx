import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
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
  it("starts idle in Web mode, with three mount points and no implicit HTTP request", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(screen.getByRole("heading", { name: "启动检查" })).toBeVisible();
    expect(screen.getByText("Web")).toBeVisible();
    expect(screen.getByText("Stage 0")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("尚未检测");
    expect(screen.getByText("GET /api/v1/healthz")).toBeVisible();
    expect(document.title).toBe("HJM·CHAT");
    for (const id of ["sidebar", "main", "inspector"]) {
      expect(document.getElementById(id)).toBeInTheDocument();
    }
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
  const button = () => screen.getByRole("button");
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

  it("targets the loopback server directly in the native shell", async () => {
    vi.stubGlobal("isTauri", true);
    const fetch = vi.fn().mockResolvedValue(healthy());
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(screen.getByText("Tauri")).toBeVisible();
    fireEvent.click(button());
    await screen.findByText("服务与数据库正常");
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:8080/api/v1/healthz", expect.any(Object));
    await waitFor(() => expect(nativeSetTitle).toHaveBeenCalledWith("HJM·CHAT"));
  });
});
