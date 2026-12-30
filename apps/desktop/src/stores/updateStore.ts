import { create } from "zustand";
import { getAppMeta, isTauri } from "../lib/platform";
import {
  bundledChangelog,
  checkAppUpdate,
  fetchChangelog,
  restartAfterUpdate,
  type ChangelogData,
  type UpdateHandle,
  type UpdateInfo,
  type UpdateProgress,
} from "../lib/updater";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "downloading"
  | "installing"
  | "ready"
  | "error";

interface UpdateState {
  currentVersion: string;
  runtimePlatform: string;
  status: UpdateStatus;
  available: UpdateInfo | null;
  progress: UpdateProgress;
  error: string;
  dismissedVersion: string | null;
  changelog: ChangelogData;
  loadingChangelog: boolean;
  init(): Promise<void>;
  checkForUpdates(options?: { silent?: boolean }): Promise<void>;
  downloadAndInstall(): Promise<void>;
  relaunch(): Promise<void>;
  refreshChangelog(): Promise<void>;
  dismissBanner(): void;
  reset(): void;
}

const initialProgress: UpdateProgress = { downloaded: 0, total: null, percent: null };
let activeHandle: UpdateHandle | null = null;
let initStarted = false;

function releaseActiveHandle() {
  const prev = activeHandle;
  activeHandle = null;
  if (prev?.close) void prev.close().catch(() => {});
}

function updateErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/abort|timeout/i.test(message)) return "检查更新超时，请稍后重试";
  if (/signature|pubkey|verify/i.test(message)) return "更新包签名校验失败，已中止安装";
  if (/network|fetch|connect|dns|ssl/i.test(message)) return "无法连接更新服务，请检查网络";
  return "检查更新失败，请稍后重试";
}

export const useUpdateStore = create<UpdateState>((set, get) => ({
  currentVersion: bundledChangelog.latest,
  runtimePlatform: "web",
  status: "idle",
  available: null,
  progress: initialProgress,
  error: "",
  dismissedVersion: null,
  changelog: bundledChangelog,
  loadingChangelog: false,

  async init() {
    if (initStarted) return;
    initStarted = true;
    const meta = await getAppMeta();
    set({ currentVersion: meta.version, runtimePlatform: meta.platform });
    void get().refreshChangelog();
    if (isTauri()) {
      void get().checkForUpdates({ silent: true });
    }
  },

  async checkForUpdates(options) {
    const silent = options?.silent ?? false;
    const state = get();
    if (state.status === "checking" || state.status === "downloading" || state.status === "installing") return;
    if (!silent) {
      set({ status: "checking", error: "" });
    }
    try {
      const meta = await getAppMeta();
      const handle = await checkAppUpdate(meta.version);
      releaseActiveHandle();
      if (handle) {
        activeHandle = handle;
        set({
          currentVersion: meta.version,
          runtimePlatform: meta.platform,
          status: "available",
          available: handle.info,
          progress: initialProgress,
          error: "",
        });
        void get().refreshChangelog();
      } else {
        set({
          currentVersion: meta.version,
          runtimePlatform: meta.platform,
          status: silent ? "idle" : "up_to_date",
          available: null,
          progress: initialProgress,
          error: "",
        });
      }
    } catch (error) {
      if (silent) {
        if (get().status === "checking") set({ status: "idle" });
        return;
      }
      set({ status: "error", error: updateErrorMessage(error) });
    }
  },

  async downloadAndInstall() {
    const handle = activeHandle;
    const current = get();
    if (!handle?.install || current.status === "downloading" || current.status === "installing") return;
    set({ status: "downloading", progress: initialProgress, error: "" });
    try {
      await handle.install((progress) => {
        if (progress.percent === 100) {
          set({ status: "installing", progress });
        } else {
          set({ status: "downloading", progress });
        }
      });
      releaseActiveHandle();
      set({ status: "ready", progress: { ...get().progress, percent: 100 }, error: "" });
    } catch (error) {
      set({ status: "error", error: updateErrorMessage(error) });
    }
  },

  async relaunch() {
    try {
      await restartAfterUpdate();
    } catch {
      set({ status: "error", error: "自动重启失败，请手动退出并重新打开 HJM·CHAT" });
    }
  },

  async refreshChangelog() {
    if (get().loadingChangelog) return;
    set({ loadingChangelog: true });
    try {
      const data = await fetchChangelog();
      set({ changelog: data, loadingChangelog: false });
    } catch {
      set({ loadingChangelog: false });
    }
  },

  dismissBanner() {
    const version = get().available?.version ?? null;
    set({ dismissedVersion: version });
  },

  reset() {
    initStarted = false;
    releaseActiveHandle();
    set({
      currentVersion: bundledChangelog.latest,
      runtimePlatform: "web",
      status: "idle",
      available: null,
      progress: initialProgress,
      error: "",
      dismissedVersion: null,
      changelog: bundledChangelog,
      loadingChangelog: false,
    });
  },
}));
