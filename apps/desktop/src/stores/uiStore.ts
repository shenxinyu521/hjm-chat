import { create } from "zustand";
import { useSocialStore } from "./socialStore";

export type Modal = "commands" | "friends" | "group" | "agents" | "settings" | "admin";

interface UIState {
  modal: Modal | null;
  inspectorOpen: boolean;
  sidebarOpen: boolean;
  busy: boolean;
  open(modal: Modal | null): void;
  focusChat(): void;
  toggleInspector(): void;
  toggleSidebar(): void;
  reset(): void;
}

function defaults() {
  return { modal: null, inspectorOpen: window.innerWidth >= 960, sidebarOpen: true, busy: false };
}

export const useUIStore = create<UIState>((set, get) => ({
  ...defaults(),
  open(modal) {
    if (get().busy) return;
    if (get().modal === "agents" && modal !== "agents") useSocialStore.getState().clearSecret();
    set({ modal });
  },
  focusChat() {
    if (window.innerWidth <= 680) set({ sidebarOpen: false, inspectorOpen: false });
    else if (window.innerWidth < 960) set({ inspectorOpen: false });
  },
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  reset: () => set(defaults()),
}));
