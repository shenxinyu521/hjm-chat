import bundledChangelogRaw from "../data/changelog.json";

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

export interface DownloadArtifact {
  arch?: string;
  label?: string;
  filename: string;
  url: string;
  size_bytes: number;
  sha256: string;
}

export type MacArchKey = "darwin_aarch64" | "darwin_x86_64";

export interface ReleaseManifest {
  version: string;
  pub_date: string;
  min_macos: string;
  notes?: string;
  dmg: DownloadArtifact;
  downloads?: Partial<Record<MacArchKey, DownloadArtifact>>;
  checksums_url?: string;
}

export const GITHUB_RELEASES_URL = "https://github.com/shenxinyu521/hjm-chat/releases";
export const bundledChangelog: ChangelogData = bundledChangelogRaw as ChangelogData;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function resolveArtifact(manifest: ReleaseManifest | null, arch: MacArchKey): DownloadArtifact | null {
  if (!manifest) return null;
  const matched = manifest.downloads?.[arch];
  if (matched) return matched;
  if (arch === "darwin_aarch64") return manifest.dmg;
  return null;
}

function isValidArtifact(value: unknown): value is DownloadArtifact {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<DownloadArtifact>;
  return (
    typeof item.filename === "string" &&
    typeof item.url === "string" &&
    typeof item.size_bytes === "number" &&
    typeof item.sha256 === "string"
  );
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
      Array.isArray(rel.sections),
  );
}

function isValidManifest(value: unknown): value is ReleaseManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ReleaseManifest>;
  if (
    typeof candidate.version !== "string" ||
    typeof candidate.pub_date !== "string" ||
    typeof candidate.min_macos !== "string" ||
    !isValidArtifact(candidate.dmg)
  ) {
    return false;
  }
  if (candidate.downloads !== undefined) {
    if (!candidate.downloads || typeof candidate.downloads !== "object") return false;
    for (const entry of Object.values(candidate.downloads)) {
      if (entry !== undefined && !isValidArtifact(entry)) return false;
    }
  }
  return true;
}

export async function loadPortalData(signal?: AbortSignal): Promise<{
  manifest: ReleaseManifest | null;
  changelog: ChangelogData;
  serviceOnline: boolean | null;
}> {
  const [manifestRes, changelogRes, healthRes] = await Promise.allSettled([
    fetch("/releases/manifest.json", { cache: "no-store", signal }),
    fetch("/releases/changelog.json", { cache: "no-store", signal }),
    fetch("/api/v1/healthz", { cache: "no-store", signal }),
  ]);

  let manifest: ReleaseManifest | null = null;
  if (manifestRes.status === "fulfilled" && manifestRes.value.ok) {
    try {
      const data: unknown = await manifestRes.value.json();
      if (isValidManifest(data)) manifest = data;
    } catch {
      manifest = null;
    }
  }

  let changelog: ChangelogData = bundledChangelog;
  if (changelogRes.status === "fulfilled" && changelogRes.value.ok) {
    try {
      const data: unknown = await changelogRes.value.json();
      if (isValidChangelog(data)) changelog = data;
    } catch {
      changelog = bundledChangelog;
    }
  }

  let serviceOnline: boolean | null = null;
  if (healthRes.status === "fulfilled") {
    if (healthRes.value.ok) {
      try {
        const data = (await healthRes.value.json()) as { status?: string; db?: string };
        serviceOnline = data.status === "ok" && data.db === "ok";
      } catch {
        serviceOnline = null;
      }
    } else {
      serviceOnline = false;
    }
  }

  return { manifest, changelog, serviceOnline };
}
