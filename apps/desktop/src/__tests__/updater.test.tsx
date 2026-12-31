import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "@hjm/protocol";
import { ChangelogModal } from "../components/modals/ChangelogModal";
import { SettingsModal } from "../components/modals/SettingsModal";
import { compareSemver, formatBytes } from "../lib/updater";
import { useAuthStore } from "../stores/authStore";
import { useUIStore } from "../stores/uiStore";
import { useUpdateStore } from "../stores/updateStore";

const tauriCheck = vi.hoisted(() => vi.fn());
const tauriRelaunch = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: tauriCheck,
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: tauriRelaunch,
}));

const testUser: User = {
  id: "00000000-0000-4000-8000-000000000001",
  chat_no: "100001",
  username: "owner",
  email: "owner@hjm.local",
  display_name: "陈一",
  avatar_url: "",
  bio: "",
  role: "owner",
  status: "active",
  created_at: "2026-12-30T00:00:00Z",
  updated_at: "2026-12-30T00:00:00Z",
};

beforeEach(() => {
  tauriCheck.mockReset();
  tauriRelaunch.mockReset();
  useUpdateStore.getState().reset();
  useUIStore.getState().reset();
  vi.stubGlobal("isTauri", false);
});

afterEach(() => {
  useUpdateStore.getState().reset();
});

describe("updater helpers", () => {
  it("compares semver strings including v-prefix and pre-releases", () => {
    expect(compareSemver("1.1.0", "1.0.0")).toBe(1);
    expect(compareSemver("1.0.0", "1.1.0")).toBe(-1);
    expect(compareSemver("v1.1.0", "1.1.0")).toBe(0);
    expect(compareSemver("1.2.0", "1.2.0-rc.1")).toBe(1);
    expect(compareSemver("1.10.0", "1.2.0")).toBe(1);
  });

  it("formats byte counts cleanly", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

describe("updateStore lifecycle", () => {
  it("runs native check, streams download progress, installs, and relaunches", async () => {
    vi.stubGlobal("isTauri", true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    const close = vi.fn().mockResolvedValue(undefined);
    const downloadAndInstall = vi.fn(async (cb: (event: unknown) => void) => {
      cb({ event: "Started", data: { contentLength: 2000 } });
      expect(useUpdateStore.getState().status).toBe("downloading");
      expect(useUpdateStore.getState().progress).toEqual({ downloaded: 0, total: 2000, percent: 0 });
      cb({ event: "Progress", data: { chunkLength: 1000 } });
      expect(useUpdateStore.getState().progress).toEqual({ downloaded: 1000, total: 2000, percent: 50 });
      cb({ event: "Finished" });
      expect(useUpdateStore.getState().status).toBe("installing");
    });

    tauriCheck.mockResolvedValueOnce({
      version: "1.2.0",
      currentVersion: "1.1.0",
      date: "2027-01-05T10:00:00Z",
      body: "### 新增\n- 语音消息支持",
      downloadAndInstall,
      close,
    });

    await useUpdateStore.getState().checkForUpdates();
    expect(useUpdateStore.getState()).toMatchObject({
      status: "available",
      available: {
        version: "1.2.0",
        currentVersion: "1.1.0",
        canInstall: true,
        notes: "### 新增\n- 语音消息支持",
      },
    });

    await useUpdateStore.getState().downloadAndInstall();
    expect(downloadAndInstall).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(useUpdateStore.getState().status).toBe("ready");

    await useUpdateStore.getState().relaunch();
    expect(tauriRelaunch).toHaveBeenCalledOnce();
  });

  it("swallows network errors during silent checks and surfaces localized errors on manual checks", async () => {
    vi.stubGlobal("isTauri", true);
    tauriCheck.mockRejectedValueOnce(new Error("signature verification failed"));
    await useUpdateStore.getState().checkForUpdates({ silent: true });
    expect(useUpdateStore.getState().status).toBe("idle");
    expect(useUpdateStore.getState().error).toBe("");

    tauriCheck.mockRejectedValueOnce(new Error("signature verification failed"));
    await useUpdateStore.getState().checkForUpdates();
    expect(useUpdateStore.getState().status).toBe("error");
    expect(useUpdateStore.getState().error).toBe("更新包签名校验失败，已中止安装");
  });

  it("detects newer releases in Web mode via /releases/manifest.json without native IPC", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.endsWith("/releases/manifest.json")) {
          return Response.json({
            version: "1.3.0",
            pub_date: "2027-02-01T00:00:00Z",
            notes: "### 新增\n- 端到端优化",
            download_url: "https://chat.sunwell.best/",
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    await useUpdateStore.getState().checkForUpdates();
    expect(tauriCheck).not.toHaveBeenCalled();
    expect(useUpdateStore.getState()).toMatchObject({
      status: "available",
      available: {
        version: "1.3.0",
        canInstall: false,
        downloadUrl: "https://chat.sunwell.best/",
      },
    });
  });
});

describe("SettingsModal and ChangelogModal update UX", () => {
  it("displays current version, checks for updates, and opens ChangelogModal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.endsWith("/api/v1/auth/sessions")) return Response.json({ sessions: [] });
        return new Response(null, { status: 404 });
      }),
    );
    useAuthStore.setState({
      phase: "authenticated",
      session: {
        user: testUser,
        access_token: "token",
        refresh_token: "refresh",
        expires_at: "2027-01-01T00:00:00Z",
      },
    });

    render(<SettingsModal user={testUser} />);
    expect(screen.getByText("关于与更新")).toBeInTheDocument();
    expect(screen.getByText("v1.1.1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await screen.findByText("当前已是最新版本");

    fireEvent.click(screen.getByRole("button", { name: "更新日志" }));
    expect(useUIStore.getState().modal).toBe("changelog");
  });

  it("renders bundled changelog entries cleanly in ChangelogModal", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    render(<ChangelogModal />);
    expect(screen.getByText("当前版本 v1.1.1")).toBeInTheDocument();
    expect(screen.getByText("v1.1.1")).toBeInTheDocument();
    expect(screen.getByText("v1.1.0")).toBeInTheDocument();
    expect(screen.getByText("v1.0.0")).toBeInTheDocument();
    await waitFor(() => expect(useUpdateStore.getState().loadingChangelog).toBe(false));
  });
});
