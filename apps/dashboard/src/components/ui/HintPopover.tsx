"use client";

import { Icon } from "@repo/ui/icons";
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DismissiblePopover } from "./Popover";

function useHintState() {
  return useState<{ id: string; pinned: boolean } | null>(null);
}

const HintContext = createContext<ReturnType<typeof useHintState> | null>(null);

/** Only one explanation should be open in a group of related controls. */
export function HintGroup({ children }: { children: ReactNode }) {
  const state = useHintState();
  return <HintContext.Provider value={state}>{children}</HintContext.Provider>;
}

function HintPanel({ id, children }: { id: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const position = () => {
      // Measure from the trigger each time, independent of any previous shift.
      panel.style.transform = panel.style.top = panel.style.bottom = "";
      const { left, right, bottom, height } = panel.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const shift = Math.max(8 - left, Math.min(0, width - 8 - right));
      if (shift) panel.style.transform = `translateX(${shift}px)`;
      if (
        bottom > window.innerHeight &&
        panel.parentElement!.getBoundingClientRect().top >= height
      ) {
        panel.style.top = "auto";
        panel.style.bottom = "100%";
      }
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, []);

  // Padding keeps the gap between the trigger and the text inside the hover target.
  return (
    <div ref={ref} className="absolute start-0 top-full z-30 w-max max-w-[min(14rem,75vw)] py-1.5">
      <div
        id={id}
        role="tooltip"
        className="rounded-xl border border-border/50 bg-popover px-3 py-2 text-start text-xs font-normal leading-relaxed text-popover-foreground shadow-lg"
      >
        {children}
      </div>
    </div>
  );
}

/** Read-only help. Hover or focus to preview, press to keep it open on touch or desktop. */
export function HintPopover({
  label,
  children,
  ariaLabel,
}: {
  label: string;
  children: ReactNode;
  ariaLabel?: string;
}) {
  const id = useId();
  const local = useHintState();
  const [active, setActive] = useContext(HintContext) ?? local;
  const open = active?.id === id;
  const preview = () =>
    setActive((current) => (current?.id === id ? current : { id, pinned: false }));
  const dismiss = () => setActive((current) => (current?.id === id ? null : current));

  return (
    <DismissiblePopover open={open} onOpenChange={dismiss} className="relative w-fit">
      <div
        className="flex"
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") preview();
        }}
        onPointerLeave={() => {
          if (open && !active.pinned) dismiss();
        }}
      >
        <button
          type="button"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-describedby={open ? id : undefined}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) preview();
          }}
          onClick={() =>
            setActive((current) =>
              current?.id === id && current.pinned ? null : { id, pinned: true },
            )
          }
          className="-my-1 flex items-center gap-1 rounded py-1 text-start text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-expanded:text-foreground"
        >
          {label}
          <Icon name="info" className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
        {open && <HintPanel id={id}>{children}</HintPanel>}
      </div>
    </DismissiblePopover>
  );
}
