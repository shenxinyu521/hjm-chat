import { invoke, isTauri as hasTauriRuntime } from "@tauri-apps/api/core";

export type ResolvedTheme = "dark" | "light";
export type ThemePreference = "system" | ResolvedTheme;
export type NativeAction = "open-settings" | "toggle-sidebar" | "open-search" | "check-updates";

const themeKey = "hjm-chat.theme";
const secretPrefix = "hjm-chat.secret.";

interface AppMeta {
  version: string;
  platform: string;
}

interface NativeCommands {
  get_app_meta(): AppMeta;
  get_runtime_config(): { api_base_url: string; ws_base_url: string };
  set_window_theme(args: { theme: ThemePreference }): void;
  set_dock_badge(args: { count: number }): void;
  focus_main_window(): void;
  secure_store_get(args: { key: string }): string | null;
  secure_store_set(args: { key: string; value: string }): void;
  secure_store_delete(args: { key: string }): void;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && hasTauriRuntime();
}

async function invokeSafely<C extends keyof NativeCommands>(
  command: C,
  ...args: Parameters<NativeCommands[C]>
): Promise<ReturnType<NativeCommands[C]> | undefined> {
  try {
    return await invoke<ReturnType<NativeCommands[C]>>(command, ...args);
  } catch {
    // IPC errors and arguments may contain credentials. Log only the command.
    console.warn("Native command failed", command);
    return undefined;
  }
}

export async function getAppMeta(): Promise<AppMeta> {
  if (isTauri()) {
    const meta = await invokeSafely("get_app_meta");
    if (typeof meta?.version === "string" && typeof meta.platform === "string") return meta;
  }
  return { version: "1.1.1", platform: "web" };
}

// An opaque body hides NSVisualEffectView even with a transparent WKWebView.
// Only expose the native backing while the chat sidebar is actually mounted.
async function enableNativeSidebar(): Promise<void> {
  if (!isTauri() || typeof document === "undefined") return;
  const { platform } = await getAppMeta();
  if (platform !== "macos" || document.getElementById("hjm-native-sidebar")) return;
  const style = document.createElement("style");
  style.id = "hjm-native-sidebar";
  const sidebar = 'body:has([data-runtime="tauri"]):has(#sidebar:not(:empty))';
  style.textContent = `
    ${sidebar} { background: none; }
    @media (prefers-reduced-transparency: reduce) {
      ${sidebar} { background: var(--bg-canvas); }
    }
  `;
  document.head.append(style);
}

void enableNativeSidebar().catch(() => console.warn("Unable to enable native sidebar transparency"));

const defaultNativeEndpoints = {
  apiBaseUrl: "https://chat.sunwell.best",
  wsBaseUrl: "wss://chat.sunwell.best",
};
let cachedNativeApiBaseUrl = defaultNativeEndpoints.apiBaseUrl;

export function getCachedNativeApiBaseUrl(): string {
  return cachedNativeApiBaseUrl;
}

export async function getServerEndpoints(): Promise<{ apiBaseUrl: string; wsBaseUrl: string }> {
  if (isTauri()) {
    const config = await invokeSafely("get_runtime_config");
    if (typeof config?.api_base_url === "string" && typeof config.ws_base_url === "string") {
      cachedNativeApiBaseUrl = config.api_base_url;
      return { apiBaseUrl: config.api_base_url, wsBaseUrl: config.ws_base_url };
    }
    // A packaged WebView has a custom origin, so the Web proxy cannot be used.
    cachedNativeApiBaseUrl = defaultNativeEndpoints.apiBaseUrl;
    return { ...defaultNativeEndpoints };
  }
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return { apiBaseUrl: "", wsBaseUrl: /^https?:\/\//.test(origin) ? origin.replace(/^http/, "ws") : "" };
}

export async function syncNativeWindowTheme(preference: ThemePreference): Promise<void> {
  if (isTauri()) await invokeSafely("set_window_theme", { theme: preference });
}

function systemMedia(): MediaQueryList | undefined {
  if (typeof window === "undefined") return undefined;
  return window.matchMedia?.("(prefers-color-scheme: dark)");
}

// WKWebView and browsers expose the same appearance media query.
export function getResolvedSystemTheme(): ResolvedTheme {
  return systemMedia()?.matches ? "dark" : "light";
}

export function onSystemThemeChange(listener: (theme: ResolvedTheme) => void): () => void {
  const media = systemMedia();
  if (!media) return () => {};
  const update = (event: MediaQueryListEvent) => listener(event.matches ? "dark" : "light");
  if (media.addEventListener) {
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }
  media.addListener?.(update);
  return () => media.removeListener?.(update);
}

export function readThemePreference(): ThemePreference {
  try {
    const value = window.localStorage.getItem(themeKey);
    if (value === "dark" || value === "light") {
      // Restore a saved override when the appearance store initializes.
      void syncNativeWindowTheme(value);
      return value;
    }
  } catch {
    // Storage may be disabled in a private or sandboxed browser.
  }
  return "system";
}

export function saveThemePreference(value: ThemePreference): void {
  try {
    window.localStorage.setItem(themeKey, value);
  } catch {
    // The in-memory choice still works for the rest of the session.
  }
  void syncNativeWindowTheme(value);
}

export async function setWindowTitle(title: string): Promise<void> {
  if (typeof document !== "undefined") document.title = title;
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(title);
  } catch (error) {
    console.warn("Unable to set native window title", error);
  }
}

export async function setDockBadge(count: number): Promise<void> {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), 9999) : 0;
  if (isTauri()) {
    await invokeSafely("set_dock_badge", { count: safeCount });
    return;
  }
  if (typeof document === "undefined") return;
  try {
    document.title = safeCount > 0 ? `(${safeCount > 99 ? "99+" : safeCount}) HJM·CHAT` : "HJM·CHAT";
  } catch {
    // A sandboxed document may not allow title changes.
  }
}

export async function focusMainWindow(): Promise<void> {
  if (isTauri()) {
    await invokeSafely("focus_main_window");
    return;
  }
  try {
    if (typeof window !== "undefined") await window.focus?.();
  } catch {
    // A browser may block focus requests even after a notification click.
  }
}

// Event callbacks can outlive their view and may return a rejected promise.
async function runPlatformCallback(callback: () => void): Promise<void> {
  try {
    await callback();
  } catch {
    console.warn("Platform event callback failed");
  }
}

export function onNativeAction(listener: (action: NativeAction) => void): () => void {
  if (!isTauri()) return () => {};
  let active = true;
  let unlisten: (() => void) | undefined;
  void import("@tauri-apps/api/event").then(async ({ listen }) => {
    if (!active) return;
    const stop = await listen<unknown>("native:action", ({ payload }) => {
      if (!active) return;
      if (
        payload === "open-settings" ||
        payload === "toggle-sidebar" ||
        payload === "open-search" ||
        payload === "check-updates"
      ) {
        void runPlatformCallback(() => listener(payload));
      }
    }, { target: "main" });
    // Cleanup can run while the IPC registration is still in flight.
    if (active) unlisten = stop;
    else await stop();
  }).catch(() => console.warn("Native action subscription failed"));

  return () => {
    if (!active) return;
    active = false;
    if (unlisten) void runPlatformCallback(unlisten);
  };
}

function validSecretKey(key: string): boolean {
  return key !== "." && key !== ".." && /^[a-z0-9_.-]{1,64}$/.test(key);
}

// Only Web mode uses localStorage. Never copy native credentials there on IPC failure.
function withWebStorage<T>(action: (storage: Storage) => T): T | undefined {
  try {
    return action(window.localStorage);
  } catch {
    // Browsers can deny access to storage itself or reject individual operations.
    return undefined;
  }
}

export async function readSecret(key: string): Promise<string | null> {
  if (!validSecretKey(key)) return null;
  if (isTauri()) {
    const value = await invokeSafely("secure_store_get", { key });
    return typeof value === "string" ? value : null;
  }
  return withWebStorage((storage) => storage.getItem(secretPrefix + key)) ?? null;
}

export async function writeSecret(key: string, value: string): Promise<void> {
  if (!validSecretKey(key)) return;
  if (isTauri()) {
    await invokeSafely("secure_store_set", { key, value });
  } else {
    withWebStorage((storage) => storage.setItem(secretPrefix + key, value));
  }
}

export async function deleteSecret(key: string): Promise<void> {
  if (!validSecretKey(key)) return;
  if (isTauri()) {
    await invokeSafely("secure_store_delete", { key });
  } else {
    withWebStorage((storage) => storage.removeItem(secretPrefix + key));
  }
}

export async function requestNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  try {
    if (typeof window === "undefined" || !window.Notification) return "unsupported";
    let permission = window.Notification.permission;
    if (permission === "default") permission = await window.Notification.requestPermission();
    if (permission === "granted" || permission === "denied" || permission === "default") return permission;
  } catch {
    // Some WebViews expose the API but reject permission requests.
  }
  return "unsupported";
}

function showNotification(title: string, options: NotificationOptions, onClick?: () => void): boolean {
  try {
    if (typeof window === "undefined" || window.Notification?.permission !== "granted") return false;
    const notification = new window.Notification(title, options);
    if (onClick) notification.onclick = onClick;
    return true;
  } catch {
    return false;
  }
}

export async function notifyUser(title: string, body: string): Promise<void> {
  showNotification(title, { body });
}

export async function notifyMessage(opts: {
  title: string;
  body: string;
  tag?: string;
  onClick?: () => void;
}): Promise<boolean> {
  const { title, body, tag, onClick } = opts;
  return showNotification(title, tag === undefined ? { body } : { body, tag }, () => {
    void focusMainWindow();
    if (onClick) void runPlatformCallback(onClick);
  });
}
