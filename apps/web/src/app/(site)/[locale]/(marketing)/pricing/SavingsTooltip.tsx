"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function SavingsTooltip({ label, amount, children }: { label: string; amount: string; children: ReactNode }) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [trigger, setTrigger] = useState<"hover" | "focus" | "press" | null>(null);
  const open = trigger !== null;

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setTrigger(null);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setTrigger(null);
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open]);

  return (
    <div
      className="pp-savings"
      ref={root}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setTrigger(current => current ?? "hover");
      }}
      onPointerLeave={() => setTrigger(current => current === "hover" ? null : current)}
    >
      <button
        type="button"
        className="pp-comparison-price"
        aria-expanded={open}
        aria-describedby={id}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setTrigger("focus");
        }}
        onBlur={() => setTrigger(null)}
        onClick={() => setTrigger(current => current === "press" ? null : "press")}
      >
        <span>{label}</span>
        <s><bdi>{amount}</bdi></s>
      </button>
      <div id={id} role="tooltip" className="pp-savings-tooltip" hidden={!open}>
        <div className="pp-savings-panel">{children}</div>
      </div>
    </div>
  );
}
