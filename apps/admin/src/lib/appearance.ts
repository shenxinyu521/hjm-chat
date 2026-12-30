import { useLayoutEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { readStorage, writeStorage } from "./storage";

export type ThemePreference = "system" | "dark" | "light";

interface AppearanceState {
  preference: ThemePreference;
  select(value: ThemePreference): void;
}

const key = "hjm-admin.theme";
const saved = readStorage(key);

export const useAppearanceStore = create<AppearanceState>((set) => ({
  preference: saved === "dark" || saved === "light" ? saved : "system",
  select(preference) {
    writeStorage(key, preference);
    set({ preference });
  },
}));

function systemTheme() {
  return window.matchMedia?.("(prefers-color-scheme: dark)");
}

function subscribe(listener: () => void) {
  const media = systemTheme();
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}

export function useAppearance() {
  const { preference, select } = useAppearanceStore();
  const dark = useSyncExternalStore(subscribe, () => systemTheme()?.matches ?? false);
  const resolved = preference === "system" ? (dark ? "dark" : "light") : preference;
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);
  return { preference, select, resolved };
}
