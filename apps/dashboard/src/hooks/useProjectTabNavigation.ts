"use client";

import { useCallback, useMemo } from "react";
import { usePathname } from "next/navigation";
import { projectEnvironmentHref, projectEnvironmentSlug } from "@/context/project-environments";

export function replaceProjectTab(id: string, tab: string, ...segments: string[]) {
  if (id) window.history.replaceState(null, "", projectEnvironmentHref(id, tab, ...segments));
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
