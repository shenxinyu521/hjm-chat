import bundledChangelogRaw from "../data/changelog.json";
import { getServerEndpoints, isTauri } from "./platform";

export interface ChangelogSection {
  title: string;
  items: string[];
}

export interface ChangelogRelease {
  version: string;
  date: string;
  sections: ChangelogSection[];
}

export interface ChangelogData {
  latest: string;
  releases: ChangelogRelease[];
}

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  date?: string;
  notes: string;
  canInstall: boolean;
  downloadUrl?: string;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
  percent: number | null;
}

export interface UpdateHandle {
  info: UpdateInfo;
  install: ((onProgress: (progress: UpdateProgress) => void) => Promise<void>) | null;
  close?: () => Promise<void>;
}

export const DOWNLOAD_PORTAL_URL = "https://chat.sunwell.best/";

export const bundledChangelog: ChangelogData = bundledChangelogRaw as ChangelogData;

function parseSemver(raw: string): [number, number, number, string] | null {
  const clean = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(clean);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ""];
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (left[i]! !== right[i]!) return left[i]! > right[i]! ? 1 : -1;
  }
  if (left[3] === right[3]) return 0;
  if (!left[3]) return 1;
  if (!right[3]) return -1;
  return left[3].localeCompare(right[3]);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isValidChangelog(value: unknown): value is ChangelogData {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ChangelogData>;
  if (typeof candidate.latest !== "string" || !Array.isArray(candidate.releases)) return false;
  return candidate.releases.every(
    (rel) =>
      rel &&
      typeof rel === "object" &&
      typeof rel.version === "string" &&
      typeof rel.date === "string" &&
      Array.isArray(rel.sections) &&
      rel.sections.every(
        (sec) =>
          sec &&
          typeof sec === "object" &&
          typeof sec.title === "string" &&
          Array.isArray(sec.items) &&
          sec.items.every((item) => typeof item === "string"),
      ),
  );
}

async function resolveReleaseBaseUrl(): Promise<string> {
  if (!isTauri()) return "";
  const { apiBaseUrl } = await getServerEndpoints();
  return apiBaseUrl.replace(/\/$/, "");
}

export async function fetchChangelog(): Promise<ChangelogData> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const base = await resolveReleaseBaseUrl();
    const response = await fetch(`${base}/releases/changelog.json`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return bundledChangelog;
    const data: unknown = await response.json();
    return isValidChangelog(data) ? data : bundledChangelog;
  } catch {
    return bundledChangelog;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkAppUpdate(currentVersion: string): Promise<UpdateHandle | null> {
  if (isTauri()) {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check({ timeout: 15_000 });
    if (!update) return null;
    const info: UpdateInfo = {
      version: update.version,
      currentVersion: update.currentVersion || currentVersion,
      date: update.date,
      notes: update.body ?? "",
      canInstall: true,
      downloadUrl: DOWNLOAD_PORTAL_URL,
    };
    return {
      info,
      install: async (onProgress) => {
        let total: number | null = null;
        let downloaded = 0;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            total = typeof event.data.contentLength === "number" && event.data.contentLength > 0
              ? event.data.contentLength
              : null;
            downloaded = 0;
            onProgress({ downloaded, total, percent: total ? 0 : null });
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            const percent = total ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
            onProgress({ downloaded, total, percent });
          } else if (event.event === "Finished") {
            onProgress({ downloaded: total ?? downloaded, total, percent: 100 });
          }
        });
      },
      close: () => update.close(),
    };
  }

  // Web preview mode checks /releases/manifest.json (graceful no-op when unhosted in local dev).
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("/releases/manifest.json", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = (await response.json()) as {
      version?: unknown;
      pub_date?: unknown;
      notes?: unknown;
      download_url?: unknown;
    };
    if (typeof data.version !== "string") return null;
    if (compareSemver(data.version, currentVersion) <= 0) return null;
    return {
      info: {
        version: data.version,
        currentVersion,
        date: typeof data.pub_date === "string" ? data.pub_date : undefined,
        notes: typeof data.notes === "string" ? data.notes : "",
        canInstall: false,
        downloadUrl: typeof data.download_url === "string" ? data.download_url : DOWNLOAD_PORTAL_URL,
      },
      install: null,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function restartAfterUpdate(): Promise<void> {
  if (isTauri()) {
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
    return;
  }
  window.location.reload();
}
