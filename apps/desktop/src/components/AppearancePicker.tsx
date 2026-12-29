import { Monitor, Moon, Sun } from "lucide-react";
import { useAppearanceStore } from "../lib/appearance";
import { ThemePreview } from "../ThemePreview";
import { Icon } from "./common";

export const modes = [
  { value: "system", name: "System", label: "跟随系统", icon: Monitor },
  { value: "dark", name: "Dark", label: "深色", icon: Moon },
  { value: "light", name: "Light", label: "浅色", icon: Sun },
] as const;

export function AppearancePicker({ compact = false }: { compact?: boolean }) {
  const { preference, select } = useAppearanceStore();
  return (
    <fieldset className={compact ? "appearance compact" : "appearance"}>
      <legend className={compact ? "sr-only" : ""}>外观</legend>
      <div className="theme-grid">
        {modes.map(({ value, name, icon, label }) => (
          <label key={value} className="theme-option" title={label}>
            <input className="sr-only" type="radio" name="theme" value={value} aria-label={name}
              checked={preference === value} onChange={() => select(value)} />
            {!compact && <ThemePreview mode={value} />}
            <span className="theme-label">
              <Icon icon={icon} size={15} />
              {!compact && label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
