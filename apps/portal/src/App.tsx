import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Check, ChevronRight, Copy, Cpu, Download,
  Moon, RefreshCw, ShieldCheck, Sun, Zap,
} from "lucide-react";
import {
  bundledChangelog, formatBytes, GITHUB_RELEASES_URL, loadPortalData, resolveArtifact,
  type ChangelogData, type MacArchKey, type ReleaseManifest,
} from "./lib/releases";

type Theme = "dark" | "light";
const THEME_KEY = "hjm-portal.theme";
const XATTR_CMD = "xattr -cr /Applications/HJM·CHAT.app";

const ARCH_OPTIONS: ReadonlyArray<{
  key: MacArchKey;
  tabLabel: string;
  heading: string;
  archTag: string;
}> = [
  {
    key: "darwin_aarch64",
    tabLabel: "Apple Silicon (M1–M4)",
    heading: "macOS · Apple Silicon (M1–M4)",
    archTag: "arm64",
  },
  {
    key: "darwin_x86_64",
    tabLabel: "Intel (x86_64)",
    heading: "macOS · Intel (x86_64)",
    archTag: "x86_64",
  },
];

function resolveInitialTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // Private mode or restricted storage.
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function renderInlineCode(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return <span key={index}>{part}</span>;
  });
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(resolveInitialTheme);
  const [selectedArch, setSelectedArch] = useState<MacArchKey>("darwin_aarch64");
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);
  const [changelog, setChangelog] = useState<ChangelogData>(bundledChangelog);
  const [serviceOnline, setServiceOnline] = useState<boolean | null>(null);
  const [copiedKey, setCopiedKey] = useState<"sha" | "cmd" | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const controller = new AbortController();
    void loadPortalData(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setManifest(result.manifest);
      setChangelog(result.changelog);
      setServiceOnline(result.serviceOnline);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  function toggleTheme() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // In-memory theme still updates.
    }
  }

  async function copyText(key: "sha" | "cmd", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
    } catch {
      // Clipboard API may be unavailable in non-secure test contexts.
    }
  }

  const latestVersion = manifest?.version ?? changelog.latest;
  const latestDate = manifest?.pub_date?.slice(0, 10) ?? changelog.releases[0]?.date ?? "";
  const activeOption = ARCH_OPTIONS.find((item) => item.key === selectedArch) ?? ARCH_OPTIONS[0]!;
  const artifact = resolveArtifact(manifest, selectedArch);
  const downloadHref = artifact?.url ?? GITHUB_RELEASES_URL;
  const isDirectDmg = !!artifact?.url;

  return (
    <div className="portal-page">
      <header className="portal-nav">
        <div className="portal-nav-inner">
          <a href="#top" className="portal-brand">
            <span className="brand-mark" aria-hidden="true">H</span>
            <span>HJM·CHAT</span>
          </a>
          <nav className="portal-nav-links" aria-label="主导航">
            <a className="nav-link" href="#changelog">更新日志</a>
            <a className="nav-link" href="/admin/">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>管理后台</span>
            </a>
            <a
              className="nav-link nav-link-external"
              href={GITHUB_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>Releases</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
            <button
              type="button"
              className="theme-toggle"
              aria-label={theme === "dark" ? "切换浅色外观" : "切换深色外观"}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </nav>
        </div>
      </header>

      <main id="top" className="portal-main">
        <section className="hero" aria-label="下载客户端">
          <div className="hero-eyebrow">
            {serviceOnline && <span className="status-dot" aria-label="云端服务在线" />}
            <span>最新版本 v{latestVersion}</span>
            {latestDate && <span>· {latestDate}</span>}
          </div>

          <h1>克制、极速的 macOS 多人即时通讯</h1>
          <p className="hero-lead">
            原生支持 Apple Silicon 与 Intel 芯片 Mac，集成全文检索、离线缓存、群治理与开放 Agent 协作，内置签名校验在线自动更新。
          </p>

          <div className="download-card">
            <div className="arch-tabs" role="tablist" aria-label="选择 Mac 芯片架构">
              {ARCH_OPTIONS.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  role="tab"
                  aria-selected={selectedArch === option.key}
                  className="arch-tab"
                  onClick={() => {
                    setSelectedArch(option.key);
                    setCopiedKey(null);
                  }}
                >
                  {option.tabLabel}
                </button>
              ))}
            </div>

            <div className="download-primary-row">
              <div className="download-primary-copy">
                <strong>{activeOption.heading}</strong>
                <span>
                  {artifact
                    ? `v${latestVersion} · macOS ${manifest?.min_macos ?? "13.0"}+ · ${activeOption.archTag} · ${formatBytes(artifact.size_bytes)}`
                    : `v${latestVersion} · macOS 13.0+ · ${activeOption.archTag}`}
                </span>
              </div>
              <a
                className="download-btn"
                href={downloadHref}
                download={isDirectDmg ? artifact.filename : undefined}
                target={isDirectDmg ? undefined : "_blank"}
                rel={isDirectDmg ? undefined : "noopener noreferrer"}
              >
                <Download size={16} aria-hidden="true" />
                <span>{isDirectDmg ? `下载 DMG · v${latestVersion}` : "前往 Releases 下载"}</span>
              </a>
            </div>

            {artifact && (
              <div className="download-meta-bar">
                <button
                  type="button"
                  className="sha-pill"
                  title="点击复制完整 SHA-256"
                  onClick={() => void copyText("sha", artifact.sha256)}
                >
                  <span>SHA-256</span>
                  <code>{artifact.sha256}</code>
                  {copiedKey === "sha" ? <Check size={12} /> : <Copy size={12} />}
                </button>
                {manifest?.checksums_url && (
                  <a className="meta-link" href={manifest.checksums_url} target="_blank" rel="noopener noreferrer">
                    校验清单<ArrowUpRight size={12} />
                  </a>
                )}
              </div>
            )}

            <details className="install-guide">
              <summary>
                <ChevronRight size={13} aria-hidden="true" />
                <span>首次安装与在线更新说明</span>
              </summary>
              <div className="install-guide-body">
                <p>
                  打开 DMG 将 <strong>HJM·CHAT</strong> 拖入「应用程序」文件夹。如 macOS 首次提示无法验证开发者，请在终端执行一次下方命令后即可正常打开：
                </p>
                <div className="cmd-row">
                  <code>{XATTR_CMD}</code>
                  <button
                    type="button"
                    className="copy-mini"
                    onClick={() => void copyText("cmd", XATTR_CMD)}
                  >
                    {copiedKey === "cmd" ? <><Check size={11} />已复制</> : <><Copy size={11} />复制</>}
                  </button>
                </div>
                <p>
                  不确定自己的 Mac 芯片类型？点击左上角苹果菜单 →「关于本机」：显示 <strong>Apple M1/M2/M3/M4</strong> 请选 Apple Silicon，显示 <strong>Intel</strong> 请选 Intel (x86_64)。安装后将按芯片自动在线更新。
                </p>
              </div>
            </details>
          </div>

          <div className="highlights">
            <article className="highlight-card">
              <span className="highlight-icon" aria-hidden="true"><Zap size={16} /></span>
              <h2>原生级流畅体验</h2>
              <p>Tauri v2 与 Rust 原生壳，侧栏毛玻璃、虚拟滚动与 IndexedDB 离线缓存。</p>
            </article>
            <article className="highlight-card">
              <span className="highlight-icon" aria-hidden="true"><RefreshCw size={16} /></span>
              <h2>签名校验在线更新</h2>
              <p>启动静默检测新版本，校验 Ed25519 签名后实时下载并原地重启生效。</p>
            </article>
            <article className="highlight-card">
              <span className="highlight-icon" aria-hidden="true"><Cpu size={16} /></span>
              <h2>私密部署与开放 Agent</h2>
              <p>独立 HJM 号与群号治理、全链路 HTTPS / WSS，并支持远程 Agent 接入。</p>
            </article>
          </div>
        </section>

        <section id="changelog" className="changelog-section" aria-label="更新日志">
          <div className="section-header">
            <div>
              <h2>更新日志</h2>
              <p>所有正式版本的完整变更记录，与客户端内更新日志及 GitHub Releases 保持同步。</p>
            </div>
          </div>

          <div className="timeline">
            {changelog.releases.map((release, index) => (
              <article key={release.version} className="release-row" id={`v${release.version}`}>
                <div className="release-rail">
                  <div className="release-version-line">
                    <span className="release-version">v{release.version}</span>
                    {index === 0 && <span className="latest-badge">最新</span>}
                  </div>
                  <time className="release-date" dateTime={release.date}>{release.date}</time>
                </div>
                <div className="release-card">
                  {release.sections.map((section) => (
                    <div key={section.title} className="release-group">
                      <h3>{section.title}</h3>
                      <ul>
                        {section.items.map((item) => (
                          <li key={item}>{renderInlineCode(item)}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </section>
      </main>

      <footer className="portal-footer">
        <div className="portal-footer-inner">
          <span>HJM·CHAT · 私有部署多人即时通讯平台</span>
          <div className="footer-links">
            <a href="/admin/">管理后台</a>
            <a href="/releases/latest.json">Updater 清单</a>
            <a href={GITHUB_RELEASES_URL} target="_blank" rel="noopener noreferrer">GitHub Releases</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
