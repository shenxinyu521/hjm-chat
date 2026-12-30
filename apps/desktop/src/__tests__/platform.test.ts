import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteSecret, focusMainWindow, getAppMeta, getCachedNativeApiBaseUrl, getServerEndpoints, notifyMessage, notifyUser,
  onNativeAction, readSecret, readThemePreference, requestNotificationPermission,
  saveThemePreference, setDockBadge, syncNativeWindowTheme, writeSecret,
} from "../lib/platform";

const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn<typeof import("@tauri-apps/api/event").listen>());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

const key = "auth.refresh_token-2";
const webKey = "hjm-chat.secret." + key;

beforeEach(() => {
  invoke.mockReset();
  listen.mockReset();
  document.title = "HJM·CHAT";
  window.localStorage.clear();
  vi.stubGlobal("isTauri", false);
});

describe("Web platform", () => {
  it("replaces and clears the unread count in the document title", async () => {
    for (const [count, title] of [
      [5, "(5) HJM·CHAT"], [99.9, "(99) HJM·CHAT"], [120, "(99+) HJM·CHAT"],
      [0, "HJM·CHAT"], [NaN, "HJM·CHAT"], [-1, "HJM·CHAT"],
    ] as const) {
      await setDockBadge(count);
      expect(document.title).toBe(title);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requests browser focus and tolerates missing or blocked focus", async () => {
    const focus = vi.fn();
    vi.stubGlobal("focus", focus);
    await focusMainWindow();
    expect(focus).toHaveBeenCalledOnce();
    focus.mockImplementation(() => { throw new DOMException("Blocked"); });
    await expect(focusMainWindow()).resolves.toBeUndefined();
    vi.stubGlobal("focus", undefined);
    await expect(focusMainWindow()).resolves.toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("tolerates a read-only document title", async () => {
    vi.spyOn(document, "title", "set").mockImplementation(() => { throw new DOMException("Blocked"); });
    await expect(setDockBadge(5)).resolves.toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns a safe cleanup without subscribing to native events", async () => {
    const unsubscribe = onNativeAction(vi.fn());
    unsubscribe();
    unsubscribe();
    await vi.dynamicImportSettled();
    expect(listen).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["http://127.0.0.1:1420/chat?session=1", "ws://127.0.0.1:1420"],
    ["https://chat.example.org:8443/app#chat", "wss://chat.example.org:8443"],
  ])("uses the origin of %s without invoking native commands", async (url, wsBaseUrl) => {
    vi.stubGlobal("location", new URL(url));
    await expect(getAppMeta()).resolves.toEqual({ version: "1.1.0", platform: "web" });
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

  it("normalizes counts for the Dock without changing the webview title", async () => {
    document.title = "Conversation";
    for (const [count, expected] of [
      [0, 0], [5.9, 5], [0.5, 0], [120, 120], [10000, 9999], [-1, 0], [NaN, 0], [Infinity, 0],
    ] as const) {
      await setDockBadge(count);
      expect(invoke).toHaveBeenLastCalledWith("set_dock_badge", { count: expected });
    }
    expect(document.title).toBe("Conversation");
  });

  it("focuses the main window exclusively through IPC", async () => {
    const focus = vi.fn();
    vi.stubGlobal("focus", focus);
    await focusMainWindow();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("focus_main_window");
    expect(focus).not.toHaveBeenCalled();
  });

  it("delivers only valid native actions and stops delivery immediately on cleanup", async () => {
    const stop = vi.fn();
    listen.mockResolvedValueOnce(stop);
    const listener = vi.fn();
    const unsubscribe = onNativeAction(listener);
    await vi.dynamicImportSettled();
    expect(listen).toHaveBeenCalledExactlyOnceWith("native:action", expect.any(Function), { target: "main" });
    const handler = listen.mock.calls[0]![1];
    const emit = (payload: unknown) => handler({ event: "native:action", id: 1, payload });
    for (const payload of [null, 1, {}, ["open-search"], "quit", "open-search ", "OPEN-SETTINGS"]) {
      emit(payload);
    }
    for (const action of ["open-settings", "toggle-sidebar", "open-search", "check-updates"]) emit(action);
    unsubscribe();
    unsubscribe();
    emit("open-search");
    expect(listener.mock.calls).toEqual([["open-settings"], ["toggle-sidebar"], ["open-search"], ["check-updates"]]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("skips registration if disposed before the event module loads", async () => {
    const unsubscribe = onNativeAction(vi.fn());
    unsubscribe();
    await vi.dynamicImportSettled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("releases a late subscription once and ignores events while disposal is pending", async () => {
    let finish!: (stop: () => void) => void;
    const pending = new Promise<() => void>((resolve) => { finish = resolve; });
    listen.mockReturnValueOnce(pending);
    const listener = vi.fn();
    const unsubscribe = onNativeAction(listener);
    await vi.dynamicImportSettled();
    expect(listen).toHaveBeenCalledOnce();
    unsubscribe();
    listen.mock.calls[0]![1]({ event: "native:action", id: 1, payload: "open-search" });
    const stop = vi.fn();
    finish(stop);
    await pending;
    unsubscribe();
    expect(stop).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
  });

  it("contains subscription and cleanup failures without logging error details", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new Error("private details");
    listen.mockRejectedValueOnce(error);
    const failed = onNativeAction(vi.fn());
    await vi.dynamicImportSettled();
    failed();
    const stop = vi.fn().mockRejectedValue(error);
    listen.mockResolvedValueOnce(stop);
    const unsubscribe = onNativeAction(vi.fn());
    await vi.dynamicImportSettled();
    unsubscribe();
    await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(2));
    expect(warning.mock.calls.flat().join(" ")).not.toContain("private details");
  });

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
    expect(getCachedNativeApiBaseUrl()).toBe("https://chat.example.org/team");
    expect(invoke.mock.calls).toEqual([["get_app_meta"], ["get_runtime_config"]]);
  });

  it("installs the vibrancy rule once and only on native macOS", async () => {
    async function loadPlatform(platform: string) {
      vi.resetModules();
      invoke.mockResolvedValueOnce({ version: "1.0.0", platform });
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
    await expect(getAppMeta()).resolves.toEqual({ version: "1.1.0", platform: "web" });
    await expect(getServerEndpoints()).resolves.toEqual({
      apiBaseUrl: "https://chat.sunwell.best",
      wsBaseUrl: "wss://chat.sunwell.best",
    });
    await expect(syncNativeWindowTheme("system")).resolves.toBeUndefined();
    await expect(setDockBadge(42)).resolves.toBeUndefined();
    await expect(focusMainWindow()).resolves.toBeUndefined();
    expect(document.title).toBe("HJM·CHAT");
    await expect(writeSecret(key, "sensitive data")).resolves.toBeUndefined();
    await expect(readSecret(key)).resolves.toBeNull();
    await expect(deleteSecret(key)).resolves.toBeUndefined();
    expect(localStorage.getItem(webKey)).toBe("web-only");
    expect(warning.mock.calls.flat().join(" ")).not.toContain("sensitive data");
  });

  it("keeps the promised result types for malformed native replies", async () => {
    invoke.mockResolvedValue({ version: 1, api_base_url: null });
    expect(await getAppMeta()).toEqual({ version: "1.1.0", platform: "web" });
    expect(await getServerEndpoints()).toEqual({
      apiBaseUrl: "https://chat.sunwell.best", wsBaseUrl: "wss://chat.sunwell.best",
    });
    expect(getCachedNativeApiBaseUrl()).toBe("https://chat.sunwell.best");
    expect(await readSecret(key)).toBeNull();
  });
});

describe.each(["web", "tauri"])("%s safeguards", (runtime) => {
  beforeEach(() => vi.stubGlobal("isTauri", runtime === "tauri"));

  it("requests notification permission only on an explicit request in the default state", async () => {
    const request = vi.fn().mockResolvedValueOnce("granted");
    const notification = Object.assign(vi.fn(), { permission: "default", requestPermission: request });
    vi.stubGlobal("Notification", notification);
    for (const permission of ["granted", "denied"]) {
      notification.permission = permission;
      expect(await requestNotificationPermission()).toBe(permission);
    }
    expect(request).not.toHaveBeenCalled();
    notification.permission = "default";
    expect(await requestNotificationPermission()).toBe("granted");
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce("default");
    expect(await requestNotificationPermission()).toBe("default");
    request.mockResolvedValueOnce(undefined);
    expect(await requestNotificationPermission()).toBe("unsupported");
    request.mockRejectedValueOnce(new DOMException("Blocked"));
    expect(await requestNotificationPermission()).toBe("unsupported");
    expect(notification).not.toHaveBeenCalled();
  });

  it("does not prompt or show a message without permission", async () => {
    const notification = Object.assign(vi.fn(), { permission: "default", requestPermission: vi.fn() });
    vi.stubGlobal("Notification", notification);
    for (const permission of ["default", "denied"]) {
      notification.permission = permission;
      expect(await notifyMessage({ title: "Title", body: "Body" })).toBe(false);
    }
    expect(notification).not.toHaveBeenCalled();
    expect(notification.requestPermission).not.toHaveBeenCalled();
  });

  it("focuses the right window before calling the message click handler", async () => {
    const notice: { onclick?: () => void } = {};
    const notification = vi.fn(function () { return notice; });
    vi.stubGlobal("Notification", Object.assign(notification, { permission: "granted" }));
    const focus = vi.fn();
    vi.stubGlobal("focus", focus);
    const onClick = vi.fn();
    const message = { title: "Chat", body: "Hello", tag: "thread-1", onClick };
    expect(await notifyMessage(message)).toBe(true);
    expect(notification).toHaveBeenCalledExactlyOnceWith("Chat", { body: "Hello", tag: "thread-1" });
    expect(onClick).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    notice.onclick?.();
    expect(onClick).toHaveBeenCalledOnce();
    if (runtime === "tauri") {
      expect(invoke).toHaveBeenCalledExactlyOnceWith("focus_main_window");
      expect(invoke).toHaveBeenCalledBefore(onClick);
      expect(focus).not.toHaveBeenCalled();
    } else {
      expect(focus).toHaveBeenCalledOnce();
      expect(focus).toHaveBeenCalledBefore(onClick);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it("focuses on a click even when no tag or callback is provided", async () => {
    const notice: { onclick?: () => void } = {};
    const notification = vi.fn(function () { return notice; });
    vi.stubGlobal("Notification", Object.assign(notification, { permission: "granted" }));
    const focus = vi.fn();
    vi.stubGlobal("focus", focus);
    expect(await notifyMessage({ title: "Chat", body: "Hello" })).toBe(true);
    expect(notification).toHaveBeenCalledExactlyOnceWith("Chat", { body: "Hello" });
    notice.onclick?.();
    expect(runtime === "tauri" ? invoke : focus).toHaveBeenCalledOnce();
  });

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
    expect(await requestNotificationPermission()).toBe("unsupported");
    expect(await notifyMessage({ title: "Title", body: "Body" })).toBe(false);
    await expect(notifyUser("Title", "Body")).resolves.toBeUndefined();
    const unavailable = vi.fn(function () { throw new TypeError("Unsupported"); });
    vi.stubGlobal("Notification", Object.assign(unavailable, { permission: "granted" }));
    await expect(notifyUser("Title", "Body")).resolves.toBeUndefined();
    expect(unavailable).toHaveBeenCalledOnce();
    expect(await notifyMessage({ title: "Title", body: "Body" })).toBe(false);
    expect(unavailable).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
  });
});
