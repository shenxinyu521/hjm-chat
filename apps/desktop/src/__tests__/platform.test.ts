import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteSecret, getAppMeta, getServerEndpoints, notifyUser, readSecret,
  readThemePreference, saveThemePreference, syncNativeWindowTheme, writeSecret,
} from "../lib/platform";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));

const key = "auth.refresh_token-2";
const webKey = "hjm-chat.secret." + key;

beforeEach(() => {
  invoke.mockReset();
  window.localStorage.clear();
  vi.stubGlobal("isTauri", false);
});

describe("Web platform", () => {
  it.each([
    ["http://127.0.0.1:1420/chat?session=1", "ws://127.0.0.1:1420"],
    ["https://chat.example.org:8443/app#chat", "wss://chat.example.org:8443"],
  ])("uses the origin of %s without invoking native commands", async (url, wsBaseUrl) => {
    vi.stubGlobal("location", new URL(url));
    await expect(getAppMeta()).resolves.toEqual({ version: "0.1.0", platform: "web" });
    await expect(getServerEndpoints()).resolves.toEqual({ apiBaseUrl: "", wsBaseUrl });
    await expect(syncNativeWindowTheme("dark")).resolves.toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("isolates secrets from ordinary storage and preserves empty values", async () => {
    localStorage.setItem(key, "unrelated");
    expect(await readSecret(key)).toBeNull();
    await writeSecret(key, "first");
    expect(localStorage.getItem(webKey)).toBe("first");
    expect(await readSecret(key)).toBe("first");
    await writeSecret(key, "");
    expect(await readSecret(key)).toBe("");
    await deleteSecret(key);
    expect(await readSecret(key)).toBeNull();
    expect(localStorage.getItem(key)).toBe("unrelated");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("tolerates unavailable storage and exceptions in every operation", async () => {
    const denied = vi.fn(() => { throw new DOMException("Blocked", "SecurityError"); });
    for (const storage of [undefined, { getItem: denied, setItem: denied, removeItem: denied }]) {
      vi.stubGlobal("localStorage", storage);
      await expect(writeSecret(key, "value")).resolves.toBeUndefined();
      await expect(readSecret(key)).resolves.toBeNull();
      await expect(deleteSecret(key)).resolves.toBeUndefined();
    }
    expect(denied).toHaveBeenCalledTimes(3);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("Tauri platform", () => {
  beforeEach(() => vi.stubGlobal("isTauri", true));

  it("reads native metadata and maps the Rust runtime configuration", async () => {
    const meta = { version: "0.1.1", platform: "macos" };
    invoke.mockResolvedValueOnce(meta).mockResolvedValueOnce({
      api_base_url: "https://chat.example.org/team",
      ws_base_url: "wss://chat.example.org/team",
    });
    expect(await getAppMeta()).toEqual(meta);
    expect(await getServerEndpoints()).toEqual({
      apiBaseUrl: "https://chat.example.org/team",
      wsBaseUrl: "wss://chat.example.org/team",
    });
    expect(invoke.mock.calls).toEqual([["get_app_meta"], ["get_runtime_config"]]);
  });

  it("installs the vibrancy rule once and only on native macOS", async () => {
    async function loadPlatform(platform: string) {
      vi.resetModules();
      invoke.mockResolvedValueOnce({ version: "0.1.0", platform });
      await import("../lib/platform");
    }
    const styles = () => document.querySelectorAll("style#hjm-native-sidebar");
    try {
      await loadPlatform("windows");
      expect(styles()).toHaveLength(0);
      await loadPlatform("macos");
      await loadPlatform("macos");
      expect(styles()).toHaveLength(1);
      expect(styles()[0]?.textContent).toContain("prefers-reduced-transparency: reduce");
    } finally {
      styles().forEach((style) => style.remove());
    }
  });

  it("passes all theme preferences through, including the system reset", async () => {
    for (const theme of ["dark", "light", "system"] as const) {
      await syncNativeWindowTheme(theme);
      expect(invoke).toHaveBeenLastCalledWith("set_window_theme", { theme });
    }
  });

  it("restores a saved override and syncs subsequent changes even without storage", () => {
    localStorage.setItem("hjm-chat.theme", "dark");
    expect(readThemePreference()).toBe("dark");
    vi.stubGlobal("localStorage", undefined);
    saveThemePreference("system");
    expect(invoke.mock.calls).toEqual([
      ["set_window_theme", { theme: "dark" }],
      ["set_window_theme", { theme: "system" }],
    ]);
  });

  it("uses the native store exclusively", async () => {
    localStorage.setItem(webKey, "web-only");
    await writeSecret(key, "native-only");
    invoke.mockResolvedValueOnce("native-only");
    expect(await readSecret(key)).toBe("native-only");
    await deleteSecret(key);
    invoke.mockResolvedValueOnce(null);
    expect(await readSecret(key)).toBeNull();
    expect(invoke.mock.calls).toEqual([
      ["secure_store_set", { key, value: "native-only" }],
      ["secure_store_get", { key }],
      ["secure_store_delete", { key }],
      ["secure_store_get", { key }],
    ]);
    expect(localStorage.getItem(webKey)).toBe("web-only");
  });

  it("handles rejected IPC without logging credentials or using the Web store", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem(webKey, "web-only");
    invoke.mockRejectedValue(new Error("IPC failure with sensitive data"));
    await expect(getAppMeta()).resolves.toEqual({ version: "0.1.0", platform: "web" });
    await expect(getServerEndpoints()).resolves.toEqual({
      apiBaseUrl: "http://127.0.0.1:8080",
      wsBaseUrl: "ws://127.0.0.1:8080",
    });
    await expect(syncNativeWindowTheme("system")).resolves.toBeUndefined();
    await expect(writeSecret(key, "sensitive data")).resolves.toBeUndefined();
    await expect(readSecret(key)).resolves.toBeNull();
    await expect(deleteSecret(key)).resolves.toBeUndefined();
    expect(localStorage.getItem(webKey)).toBe("web-only");
    expect(warning.mock.calls.flat().join(" ")).not.toContain("sensitive data");
  });

  it("keeps the promised result types for malformed native replies", async () => {
    invoke.mockResolvedValue({ version: 1, api_base_url: null });
    expect(await getAppMeta()).toEqual({ version: "0.1.0", platform: "web" });
    expect(await getServerEndpoints()).toEqual({
      apiBaseUrl: "http://127.0.0.1:8080", wsBaseUrl: "ws://127.0.0.1:8080",
    });
    expect(await readSecret(key)).toBeNull();
  });
});

describe.each(["web", "tauri"])("%s safeguards", (runtime) => {
  beforeEach(() => vi.stubGlobal("isTauri", runtime === "tauri"));

  it("rejects invalid keys before accessing either store", async () => {
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    for (const invalid of ["", ".", "..", "../", "a/b", "a\\b", "UPPER", "a\n", "a".repeat(65)]) {
      await writeSecret(invalid, "value");
      expect(await readSecret(invalid)).toBeNull();
      await deleteSecret(invalid);
    }
    expect(invoke).not.toHaveBeenCalled();
    for (const method of Object.values(storage)) expect(method).not.toHaveBeenCalled();
  });

  it("only notifies with prior permission, without prompting", async () => {
    const notification = Object.assign(vi.fn(), { permission: "default", requestPermission: vi.fn() });
    vi.stubGlobal("Notification", notification);
    await notifyUser("Title", "Body");
    notification.permission = "denied";
    await notifyUser("Title", "Body");
    expect(notification).not.toHaveBeenCalled();
    notification.permission = "granted";
    await notifyUser("Title", "Body");
    expect(notification).toHaveBeenCalledExactlyOnceWith("Title", { body: "Body" });
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("tolerates missing or unusable notifications", async () => {
    vi.stubGlobal("Notification", undefined);
    await expect(notifyUser("Title", "Body")).resolves.toBeUndefined();
    const unavailable = vi.fn(function () { throw new TypeError("Unsupported"); });
    vi.stubGlobal("Notification", Object.assign(unavailable, { permission: "granted" }));
    await expect(notifyUser("Title", "Body")).resolves.toBeUndefined();
    expect(unavailable).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
});
