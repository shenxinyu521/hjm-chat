import { useEffect, useState, type ReactNode } from "react";
import {
  AlertCircle, Check, ChevronLeft, ChevronRight, Copy, LoaderCircle, Monitor, Moon, Sun,
} from "lucide-react";
import { useAppearance, type ThemePreference } from "../lib/appearance";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function BrandMark({ large = false }: { large?: boolean }) {
  return <span className={large ? "brand-mark large" : "brand-mark"} aria-hidden="true">H</span>;
}

export function avatarTone(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return hash % 6;
}

export function initials(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return clean.slice(0, /^[\u4e00-\u9fff]/.test(clean) ? 1 : 2).toUpperCase();
}

export function compactId(id?: string | null): string {
  if (!id) return "—";
  if (uuidPattern.test(id)) return id.slice(0, 8);
  if (id.length > 16 && /^[0-9a-f_-]+$/i.test(id)) return id.slice(0, 10) + "…";
  if (id.length > 24) return id.slice(0, 14) + "…";
  return id;
}

export function formatShortDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${m}-${d} ${hh}:${mm}`;
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

const themeChoices: ReadonlyArray<{ value: ThemePreference; label: string; icon: typeof Sun }> = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "dark", label: "深色", icon: Moon },
  { value: "light", label: "浅色", icon: Sun },
];

export function ThemeSwitch({ compact = false }: { compact?: boolean }) {
  const { preference, select } = useAppearance();
  return (
    <div
      className={compact ? "segmented theme-switch compact" : "segmented theme-switch"}
      role="radiogroup"
      aria-label="外观"
    >
      {themeChoices.map(({ value, label, icon: Glyph }) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={preference === value}
          aria-label={label}
          title={label}
          onClick={() => select(value)}
        >
          <Glyph size={14} strokeWidth={1.75} aria-hidden="true" />
          {!compact && <span>{label}</span>}
        </button>
      ))}
    </div>
  );
}

export function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Ignore denied clipboard permissions.
    }
  }

  return (
    <button type="button" className="btn small" onClick={() => void copy()}>
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      {copied ? "已复制" : label}
    </button>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  if (!message) return null;
  return (
    <div className="error-banner" role="alert">
      <AlertCircle size={15} strokeWidth={1.8} aria-hidden="true" />
      <span>{message}</span>
      {onRetry && <button type="button" className="link-btn" onClick={onRetry}>重试</button>}
    </div>
  );
}

export function Spinner({ label = "正在加载…" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-xs secondary">
      <LoaderCircle size={14} className="spin" aria-hidden="true" />
      {label}
    </span>
  );
}

export function EmptyState({ icon, title, subtitle }: { icon?: ReactNode; title: string; subtitle?: string }) {
  return (
    <div className="empty-block">
      {icon}
      <strong style={{ color: "var(--text-primary)", fontSize: 13 }}>{title}</strong>
      {subtitle && <span>{subtitle}</span>}
    </div>
  );
}

export function ConfirmButton({
  label, confirmLabel, danger = true, busy = false, onConfirm,
}: {
  label: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  const [armed, setArmed] = useState(false);

  if (!armed) {
    return (
      <button
        type="button"
        className={danger ? "link-btn danger" : "link-btn"}
        disabled={busy}
        onClick={() => setArmed(true)}
      >
        {label}
      </button>
    );
  }

  return (
    <span className="row-actions">
      <button
        type="button"
        className={danger ? "link-btn danger" : "link-btn"}
        disabled={busy}
        onClick={async () => {
          try {
            await onConfirm();
          } finally {
            setArmed(false);
          }
        }}
      >
        {confirmLabel ?? `确认${label}`}
      </button>
      <button type="button" className="link-btn secondary" disabled={busy} onClick={() => setArmed(false)}>
        取消
      </button>
    </span>
  );
}

export function Pager({
  offset, limit, total, loading, onChange,
}: {
  offset: number;
  limit: number;
  total: number;
  loading?: boolean;
  onChange: (nextOffset: number) => void;
}) {
  if (total <= 0) return null;
  const from = offset + 1;
  const to = Math.min(offset + limit, total);
  return (
    <div className="pager-bar">
      <span className="mono">第 {from}–{to} 条 · 共 {total} 条</span>
      {total > limit && (
        <div className="pager-actions">
          <button
            type="button"
            className="btn small"
            disabled={loading || offset <= 0}
            onClick={() => onChange(Math.max(0, offset - limit))}
          >
            <ChevronLeft size={14} aria-hidden="true" />
            上一页
          </button>
          <button
            type="button"
            className="btn small"
            disabled={loading || offset + limit >= total}
            onClick={() => onChange(offset + limit)}
          >
            下一页
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
