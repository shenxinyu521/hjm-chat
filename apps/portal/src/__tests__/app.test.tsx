import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { formatBytes } from "../lib/releases";

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

describe("HJM·CHAT download portal", () => {
  it("formats installer file sizes cleanly", () => {
    expect(formatBytes(0)).toBe("—");
    expect(formatBytes(512 * 1024)).toBe("512 KB");
    expect(formatBytes(2.85 * 1024 * 1024)).toBe("2.85 MB");
  });

  it("renders dual-arch macOS downloads (Apple Silicon & Intel), switches SHA-256, and copies checksum", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const armSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const intelSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/releases/manifest.json") {
          return Response.json({
            version: "1.1.1",
            pub_date: "2026-12-31T04:00:00Z",
            min_macos: "13.0",
            dmg: {
              filename: "HJM-CHAT_1.1.1_aarch64.dmg",
              url: "/releases/v1.1.1/HJM-CHAT_1.1.1_aarch64.dmg",
              size_bytes: 3_145_728,
              sha256: armSha,
            },
            downloads: {
              darwin_aarch64: {
                arch: "aarch64",
                label: "Apple Silicon (M1–M4)",
                filename: "HJM-CHAT_1.1.1_aarch64.dmg",
                url: "/releases/v1.1.1/HJM-CHAT_1.1.1_aarch64.dmg",
                size_bytes: 3_145_728,
                sha256: armSha,
              },
              darwin_x86_64: {
                arch: "x64",
                label: "Intel (x86_64)",
                filename: "HJM-CHAT_1.1.1_x64.dmg",
                url: "/releases/v1.1.1/HJM-CHAT_1.1.1_x64.dmg",
                size_bytes: 4_194_304,
                sha256: intelSha,
              },
            },
            checksums_url: "/releases/v1.1.1/SHA256SUMS.txt",
          });
        }
        if (input === "/api/v1/healthz") {
          return Response.json({ status: "ok", db: "ok" });
        }
        return new Response(null, { status: 404 });
      }),
    );

    render(<App />);

    const downloadLink = await screen.findByRole("link", { name: /下载 DMG · v1\.1\.1/ });
    expect(downloadLink).toHaveAttribute("href", "/releases/v1.1.1/HJM-CHAT_1.1.1_aarch64.dmg");
    expect(screen.getByLabelText("云端服务在线")).toBeInTheDocument();
    expect(screen.getByText(/3\.00 MB/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Intel (x86_64)" }));
    expect(screen.getByRole("link", { name: /下载 DMG · v1\.1\.1/ })).toHaveAttribute(
      "href",
      "/releases/v1.1.1/HJM-CHAT_1.1.1_x64.dmg",
    );
    expect(screen.getByText(/4\.00 MB/)).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("点击复制完整 SHA-256"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(intelSha));
  });

  it("falls back to bundled changelog and GitHub Releases when manifest is unavailable, and toggles theme", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    render(<App />);

    const fallbackLink = screen.getByRole("link", { name: /前往 Releases 下载/ });
    expect(fallbackLink).toHaveAttribute("href", "https://github.com/shenxinyu521/hjm-chat/releases");
    const changelogSection = within(screen.getByRole("region", { name: "更新日志" }));
    expect(changelogSection.getByText("v1.1.1")).toBeInTheDocument();
    expect(changelogSection.getByText("v1.1.0")).toBeInTheDocument();
    expect(changelogSection.getByText("v0.1.0")).toBeInTheDocument();

    const initialTheme = document.documentElement.dataset.theme;
    const toggle = screen.getByRole("button", { name: /切换(深|浅)色外观/ });
    fireEvent.click(toggle);
    expect(document.documentElement.dataset.theme).not.toBe(initialTheme);
  });
});
