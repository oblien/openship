import { useSyncExternalStore } from "react";
import { vi } from "vitest";

// Next updates usePathname on native history changes. The catch-all layout
// stays mounted with its original params during a shallow switch.
export function useTestPathname() {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener("popstate", listener);
      return () => window.removeEventListener("popstate", listener);
    },
    () => window.location.pathname,
  );
}

export function simulateProjectHistory() {
  window.history.replaceState(null, "", "/");
  const replace = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, "replaceState").mockImplementation((...args) => {
    replace(...args);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}
