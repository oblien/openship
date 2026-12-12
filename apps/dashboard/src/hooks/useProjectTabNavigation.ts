"use client";

import { useCallback, useMemo } from "react";
import { usePathname } from "next/navigation";
import { projectEnvironmentHref, projectEnvironmentSlug } from "@/context/project-environments";

export function replaceProjectTab(id: string, tab: string, ...segments: string[]) {
  if (id) window.history.replaceState(null, "", projectEnvironmentHref(id, tab, ...segments));
}

/** Same-project links only change the client-side tab. Keep query strings for
 * deep links, and leave new tabs and cross-project navigation to Next. */
export function projectTabLink(id: string, href: string) {
  if (!id || !projectEnvironmentSlug(id, href.split(/[?#]/, 1)[0]!)) return { href };
  return {
    href,
    prefetch: false as const,
    onNavigate(event: { preventDefault(): void }) {
      if (!projectEnvironmentSlug(id, window.location.pathname)) return;
      event.preventDefault();
      window.history.pushState(null, "", href);
    },
  };
}

/** Next tracks native history changes through usePathname. The catch-all params
 * alone still describe the initial request after a shallow tab switch. */
export function useProjectTabNavigation(id: string, initialSlug?: string[]) {
  const pathname = usePathname();
  const slug = useMemo(
    () => (pathname ? projectEnvironmentSlug(id, pathname) : undefined) ?? initialSlug,
    [id, pathname, initialSlug],
  );
  const setActiveTab = useCallback(
    (tab: string, ...segments: string[]) => replaceProjectTab(id, tab, ...segments),
    [id],
  );
  return { slug, setActiveTab };
}
