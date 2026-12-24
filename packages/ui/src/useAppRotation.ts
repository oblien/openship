"use client";

import { useEffect, useRef, useState } from "react";

/** Start with the first apps in catalog order so the server and client agree. */
export function useAppRotation<T>(
  apps: readonly T[],
  size: number,
  {
    paused = false,
    pinned = -1,
    intervalMs = 5_000,
  }: {
    paused?: boolean;
    pinned?: number;
    intervalMs?: number;
  } = {},
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState(() => Array.from({ length: size }, (_, i) => i));
  const previousSlot = useRef(-1);

  useEffect(() => {
    const element = rootRef.current;
    if (paused || apps.length <= size || !element || typeof IntersectionObserver === "undefined")
      return;
    const candidates = Array.from({ length: size }, (_, i) => i).filter((i) => i !== pinned);
    if (!candidates.length) return;
    const indices = Array.from({ length: apps.length }, (_, i) => i);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(timer);
      if (!visible || document.hidden || motion.matches) return;
      timer = setInterval(() => {
        if (element.matches(":focus-within")) return;
        const next =
          candidates.length > 1 ? candidates.filter((i) => i !== previousSlot.current) : candidates;
        const slot = next[Math.floor(Math.random() * next.length)];
        previousSlot.current = slot;
        const choice = Math.random();
        setSlots((current) => {
          const available = indices.filter((i) => !current.includes(i));
          const replacement = available[Math.floor(choice * available.length)];
          return current.map((app, index) => (index === slot ? replacement : app));
        });
      }, intervalMs);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(element);
    document.addEventListener("visibilitychange", sync);
    motion.addEventListener("change", sync);
    return () => {
      clearInterval(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", sync);
    };
  }, [apps.length, size, paused, pinned, intervalMs]);

  return {
    rootRef,
    visibleApps: slots.map((index) => apps[index]).filter((app) => app !== undefined),
  };
}
