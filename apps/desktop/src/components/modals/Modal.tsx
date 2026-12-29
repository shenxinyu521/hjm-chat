import { useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useUIStore } from "../../stores/uiStore";
import { IconButton } from "../common";

export function Modal({ title, children, variant = "dialog" }: {
  title: string; children: ReactNode; variant?: "dialog" | "palette" | "drawer";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { open, busy } = useUIStore();
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    const previous = document.activeElement;
    const workspace = document.querySelector<HTMLElement>(".workspace");
    if (workspace) workspace.inert = true;
    const target = panel.querySelector<HTMLElement>("[data-initial-focus]") ?? panel;
    target.focus();
    function keydown(event: KeyboardEvent) {
      if (event.isComposing || !panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        open(null);
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
        "button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], summary",
      )).filter((el) => el.tabIndex !== -1);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return event.preventDefault();
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener("keydown", keydown);
      if (workspace) workspace.inert = false;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  return (
    <div className={"backdrop " + variant} onMouseDown={(event) => {
      if (event.currentTarget === event.target) open(null);
    }}>
      <div role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="modal" ref={ref}>
        {variant !== "palette" && (
          <header className="modal-header">
            <h2>{title}</h2>
            <IconButton icon={X} label="关闭" disabled={busy} onClick={() => open(null)} />
          </header>
        )}
        {children}
      </div>
    </div>
  );
}
