import { create } from "zustand";
import { useSocialStore } from "./socialStore";

export type Modal = "commands" | "friends" | "group" | "agents" | "settings" | "admin";

const agentsKey = "hjm-chat.agents-enabled";
type LightboxImage = { url: string; filename: string };

interface UIState {
  modal: Modal | null;
  inspectorOpen: boolean;
  sidebarOpen: boolean;
  busy: boolean;
  agentsEnabled: boolean;
  lightboxUrl: LightboxImage | null;
  setAgentsEnabled(enabled: boolean): void;
  openLightbox(...args: [url: string, filename: string] | [image: LightboxImage]): void;
  closeLightbox(): void;
  open(modal: Modal | null): void;
  focusChat(): void;
  toggleInspector(): void;
  toggleSidebar(): void;
  reset(): void;
}

function defaults() {
  let agentsEnabled = false;
  try {
    agentsEnabled = window.localStorage.getItem(agentsKey) === "true";
  } catch {
    // Storage may be unavailable in a private window.
  }
  return {
    modal: null, inspectorOpen: window.innerWidth >= 960, sidebarOpen: true, busy: false,
    agentsEnabled, lightboxUrl: null,
  };
}

export const useUIStore = create<UIState>((set, get) => ({
  ...defaults(),
  setAgentsEnabled(enabled) {
    try {
      window.localStorage.setItem(agentsKey, String(enabled));
    } catch {
      // Keep the preference usable in memory when writes are denied.
    }
    set({ agentsEnabled: enabled });
  },
  openLightbox(...args) {
    set({ lightboxUrl: args.length === 1 ? args[0] : { url: args[0], filename: args[1] } });
  },
  closeLightbox: () => set({ lightboxUrl: null }),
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
