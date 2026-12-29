import type { ResolvedTheme, ThemePreference } from "./lib/platform";

// The miniatures share the actual surface tokens, including in split System mode.
function Artwork({ palette }: { palette: ResolvedTheme }) {
  return (
    <svg className="theme-art" data-palette={palette} viewBox="0 0 180 112" fill="none">
      <rect width="180" height="112" fill="var(--bg-canvas)" />
      <rect width="180" height="112" fill="var(--accent-soft)" />
      <rect x="14" y="14" width="152" height="102" rx="8" fill="var(--bg-canvas)" />
      <path d="M14 22Q14 14 22 14H62V112H14Z" fill="var(--bg-surface-2)" />
      <path d="M62 14V112M62 35H166" stroke="var(--border-card)" />
      <g opacity=".85">
        <circle cx="23" cy="24" r="2.2" fill="var(--status-danger)" />
        <circle cx="30" cy="24" r="2.2" fill="var(--status-warning)" />
        <circle cx="37" cy="24" r="2.2" fill="var(--status-success)" />
      </g>
      <rect x="19" y="39" width="38" height="14" rx="4" fill="var(--bg-active)" />
      <g fill="var(--text-muted)">
        <circle cx="26" cy="46" r="4" fill="var(--accent)" />
        <rect x="33" y="44.5" width="18" height="3" rx="1.5" fill="var(--accent-text)" />
        <g opacity=".38">
          <circle cx="26" cy="63" r="4" />
          <rect x="33" y="61.5" width="15" height="3" rx="1.5" />
          <circle cx="26" cy="80" r="4" />
          <rect x="33" y="78.5" width="19" height="3" rx="1.5" />
          <circle cx="26" cy="97" r="4" />
          <rect x="33" y="95.5" width="12" height="3" rx="1.5" />
        </g>
        <rect x="72" y="23" width="24" height="3" rx="1.5" fill="var(--text-primary)" opacity=".68" />
        <circle cx="154" cy="24" r="3" opacity=".48" />
        <circle cx="77" cy="51" r="5" opacity=".4" />
        <circle cx="77" cy="95" r="5" opacity=".4" />
      </g>
      <rect x="86" y="45" width="43" height="13" rx="5" fill="var(--bg-surface-2)" />
      <rect x="107" y="67" width="49" height="13" rx="5" fill="var(--accent)" />
      <rect x="86" y="89" width="30" height="13" rx="5" fill="var(--bg-surface-2)" />
      <path d="M92 51.5H121M92 95.5H109" stroke="var(--text-muted)" opacity=".48" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M114 73.5H148" stroke="var(--accent-on)" opacity=".84" strokeWidth="2.5" strokeLinecap="round" />
      <rect x="14" y="14" width="152" height="108" rx="8" stroke="var(--border-card)" />
    </svg>
  );
}

export function ThemePreview({ mode }: { mode: ThemePreference }) {
  return (
    <span aria-hidden="true" className="theme-preview relative block overflow-hidden">
      {mode !== "dark" && <Artwork palette="light" />}
      {mode !== "light" && <Artwork palette="dark" />}
    </span>
  );
}
