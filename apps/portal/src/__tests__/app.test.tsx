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

  it("renders live release manifest with direct DMG link, SHA-256 copy, and live health dot", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/releases/manifest.json") {
          return Response.json({
            version: "1.1.0",
            pub_date: "2026-12-30T12:00:00Z",
            min_macos: "13.0",
            dmg: {
              filename: "HJM·CHAT_1.1.0_aarch64.dmg",
              url: "/releases/v1.1.0/HJM·CHAT_1.1.0_aarch64.dmg",
              size_bytes: 3_145_728,
              sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
            },
            checksums_url: "/releases/v1.1.0/SHA256SUMS.txt",
          });
        }
        if (input === "/api/v1/healthz") {
          return Response.json({ status: "ok", db: "ok" });
        }
        return new Response(null, { status: 404 });
      }),
    );

    render(<App />);

    const downloadLink = await screen.findByRole("link", { name: /下载 DMG · v1\.1\.0/ });
    expect(downloadLink).toHaveAttribute("href", "/releases/v1.1.0/HJM·CHAT_1.1.0_aarch64.dmg");
    expect(downloadLink).toHaveAttribute("download", "HJM·CHAT_1.1.0_aarch64.dmg");
    expect(screen.getByLabelText("云端服务在线")).toBeInTheDocument();
    expect(screen.getByText(/3\.00 MB/)).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("点击复制完整 SHA-256"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      ),
    );
  });

  it("falls back to bundled changelog and GitHub Releases when manifest is unavailable, and toggles theme", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    render(<App />);

    const fallbackLink = screen.getByRole("link", { name: /前往 Releases 下载/ });
    expect(fallbackLink).toHaveAttribute("href", "https://github.com/shenxinyu521/hjm-chat/releases");
    const changelogSection = within(screen.getByRole("region", { name: "更新日志" }));
    expect(changelogSection.getByText("v1.1.0")).toBeInTheDocument();
    expect(changelogSection.getByText("v1.0.0")).toBeInTheDocument();
    expect(changelogSection.getByText("v0.1.0")).toBeInTheDocument();

    const initialTheme = document.documentElement.dataset.theme;
    const toggle = screen.getByRole("button", { name: /切换(深|浅)色外观/ });
    fireEvent.click(toggle);
    expect(document.documentElement.dataset.theme).not.toBe(initialTheme);
  });
});
