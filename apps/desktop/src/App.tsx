import { useEffect } from "react";
import { AppWindow, Globe2, Monitor, Moon, Sun } from "lucide-react";
import { HealthBar } from "./HealthBar";
import { ThemePreview } from "./ThemePreview";
import { useAppearance } from "./lib/appearance";
import { isTauri, setWindowTitle } from "./lib/platform";

const modes = [
  { value: "system", name: "System", icon: Monitor },
  { value: "dark", name: "Dark", icon: Moon },
  { value: "light", name: "Light", icon: Sun },
] as const;

export default function App() {
  const native = isTauri();
  const RuntimeIcon = native ? AppWindow : Globe2;
  const { preference, select, resolved } = useAppearance();
  useEffect(() => { void setWindowTitle("HJM·CHAT"); }, []);

  return (
    <div className="window flex min-h-dvh flex-col" data-runtime={native ? "tauri" : "web"}>
      <header className="titlebar flex shrink-0 items-center justify-between" data-tauri-drag-region>
        <div className="brand flex items-center" data-tauri-drag-region>
          <svg aria-hidden="true" className="brand-icon" viewBox="0 0 24 24" fill="none">
            <path d="M3 8a5 5 0 0 1 5-5h8a5 5 0 0 1 5 5v6a5 5 0 0 1-5 5h-5l-5.5 3v-3.6A5 5 0 0 1 3 14Z" fill="var(--accent)" />
            <path d="M9 7.5v7m6-7v7M9 11h6" stroke="var(--accent-on)" strokeWidth="2.25" strokeLinecap="round" />
          </svg>
          HJM·CHAT
        </div>
        <span className="runtime inline-flex items-center" data-tauri-drag-region>
          <RuntimeIcon size={15} strokeWidth={1.75} aria-hidden="true" />
          {native ? "Tauri" : "Web"}
        </span>
      </header>

      <div className="workspace grid flex-1">
        <aside id="sidebar" aria-label="侧栏" />
        <main id="main" className="grid min-w-0 place-items-center">
          <div className="startup w-full">
            <div className="heading flex items-center">
              <h1>启动检查</h1>
              <span className="stage">Stage 0</span>
            </div>
            <fieldset>
              <legend className="w-full">
                <span className="flex items-center justify-between">
                  <span>外观</span>
                  <span className="theme-hint">
                    {preference === "system" ? "跟随系统" : "当前外观"} · {resolved === "dark" ? "深色" : "浅色"}
                  </span>
                </span>
              </legend>
              <div className="theme-grid grid grid-cols-3">
                {modes.map(({ value, name, icon: Icon }) => (
                  <label key={value} className="theme-option min-w-0 cursor-pointer">
                    <input
                      className="sr-only" type="radio" name="theme" value={value}
                      checked={preference === value} onChange={() => select(value)}
                    />
                    <ThemePreview mode={value} />
                    <span className="theme-label flex items-center justify-center">
                      <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                      {name}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <HealthBar />
          </div>
        </main>
        <aside id="inspector" aria-label="详情面板" />
      </div>
    </div>
  );
}
