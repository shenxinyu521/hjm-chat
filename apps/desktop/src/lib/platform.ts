import { isTauri as hasTauriRuntime } from "@tauri-apps/api/core";

export type ResolvedTheme = "dark" | "light";
export type ThemePreference = "system" | ResolvedTheme;

const themeKey = "hjm-chat.theme";

export function isTauri(): boolean {
  return typeof window !== "undefined" && hasTauriRuntime();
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
    if (value === "dark" || value === "light") return value;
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
