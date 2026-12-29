import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import {
  AlertCircle, Check, Copy, LoaderCircle, Megaphone, type LucideIcon,
} from "lucide-react";
import { errorText, resolveMediaUrl } from "../api/httpClient";
import type { Profile } from "./directory";

export function Icon({ icon: Glyph, size = 16, className }: {
  icon: LucideIcon; size?: number; className?: string;
}) {
  return <Glyph size={size} className={className} strokeWidth={1.75} aria-hidden="true" />;
}

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path d="M7.25 6.25v11.5M16.75 6.25v11.5M7.25 12h9.5" stroke="var(--accent-on)" strokeWidth="2.35" strokeLinecap="round" />
      </svg>
    </span>
  );
}

export function IconButton({ icon, label, size, className = "", ...props }: {
  icon: LucideIcon; label: string; size?: number;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-label={label} title={label} className={"icon-button " + className} {...props}>
      <Icon icon={icon} size={size} />
    </button>
  );
}

function toneIndex(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  return Math.abs(hash) % 6;
}

function monogram(person: Profile): string {
  const source = person.name.trim() || person.handle?.trim() || "?";
  if (person.kind === "agent") {
    const ascii = (person.handle || person.name).replace(/[^a-zA-Z0-9]/g, "");
    if (ascii.length >= 2) return ascii.slice(0, 2).toUpperCase();
    return Array.from(source).slice(0, 2).join("").toUpperCase();
  }
  return Array.from(source)[0]?.toLocaleUpperCase() ?? "?";
}

export function Avatar({ person, size = "normal", presence = true }: {
  person: Profile; size?: "small" | "normal" | "large"; presence?: boolean;
}) {
  const [broken, setBroken] = useState("");
  const image = person.avatar ? resolveMediaUrl(person.avatar) : "";
  const tone = person.kind === "human" ? toneIndex(person.id || person.name) : undefined;
  return (
    <span className="avatar" data-kind={person.kind} data-size={size} data-tone={tone} aria-hidden="true">
      {image && image !== broken && /^(https?:\/\/|\/(?!\/))/.test(image)
        ? <img src={image} alt="" referrerPolicy="no-referrer" onError={() => setBroken(image)} />
        : person.kind === "system"
          ? <Icon icon={Megaphone} size={size === "small" ? 14 : 17} />
          : <span className={person.kind === "agent" ? "avatar-mono" : ""}>{monogram(person)}</span>}
      {presence && person.online !== undefined && <i className="presence" data-online={person.online} />}
    </span>
  );
}

export function IdPill({ label, value, copyable = true }: { label: string; value: string; copyable?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Clipboard may be restricted in non-HTTPS contexts.
    }
  }

  if (!copyable) {
    return (
      <span className="id-pill">
        <span className="id-pill-label">{label}</span>
        <span className="id-pill-value">{value}</span>
      </span>
    );
  }
  return (
    <button type="button" className="id-pill interactive" onClick={copy} title={`复制 ${label} ${value}`}>
      <span className="id-pill-label">{label}</span>
      <span className="id-pill-value">{value}</span>
      <Icon icon={copied ? Check : Copy} size={12} className={copied ? "success" : ""} />
    </button>
  );
}

export function Spinner({ label = "加载中…" }: { label?: string }) {
  return <span className="spinner" role="status"><Icon icon={LoaderCircle} className="spin" />{label}</span>;
}

export function ErrorLine({ children, retry }: { children: ReactNode; retry?: () => void }) {
  if (!children) return null;
  return (
    <div className="error-line" role="alert">
      <Icon icon={AlertCircle} /><span>{children}</span>
      {retry && <button type="button" className="link" onClick={retry}>重试</button>}
    </div>
  );
}

export function useAction() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<unknown>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run, clear: () => setError("") };
}

export function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("已复制");
    } catch {
      setStatus("请手动复制");
    }
  }
  return (
    <button type="button" className="copy-button" onClick={copy}>
      <Icon icon={status === "已复制" ? Check : Copy} size={14} />
      <span aria-live="polite">{status || label}</span>
    </button>
  );
}
