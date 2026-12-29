import { useLayoutEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import {
  getResolvedSystemTheme, onSystemThemeChange, readThemePreference, saveThemePreference,
  type ThemePreference,
} from "./platform";

interface AppearanceState {
  preference: ThemePreference;
  select: (value: ThemePreference) => void;
}

export const useAppearanceStore = create<AppearanceState>((set) => ({
  preference: readThemePreference(),
  select: (preference) => {
    set({ preference });
    saveThemePreference(preference);
  },
}));

export function useAppearance() {
  const { preference, select } = useAppearanceStore();
  const system = useSyncExternalStore(onSystemThemeChange, getResolvedSystemTheme);
  const resolved = preference === "system" ? system : preference;
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);
  return { preference, select, resolved };
}
