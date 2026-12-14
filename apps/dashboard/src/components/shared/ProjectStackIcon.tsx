"use client";

import { isServicesFramework } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { getFrameworkConfig } from "@/components/import-project/Frameworks";

// Stable across refreshes, renames, and the grid/list switch.
function tileHue(seed: string) {
  let hash = 0;
  for (const character of seed) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return [24, 265, 184, 318, 213, 86, 346, 243][hash % 8];
}

/** Fallback identity after a project icon or catalog logo, shared by project rows
 * and deployment history. A missing framework never implies a static site. */
export function ProjectStackIcon({
  framework,
  fallbackSeed,
  serviceDeploymentMode,
  className = "size-6",
}: {
  framework?: string | null;
  fallbackSeed?: string;
  serviceDeploymentMode?: "services" | "single";
  className?: string;
}) {
  const config = getFrameworkConfig(framework ?? "");
  const stack = isServicesFramework(framework) || (config.id === "unknown" && serviceDeploymentMode === "services");
  if (stack || config.id === "unknown") {
    const icon = <Icon name={stack ? "layers" : "window"} className={className} />;
    if (!fallbackSeed) return icon;
    return (
      <span className="project-icon-tile grid size-full place-items-center"
        style={{ "--project-hue": tileHue(fallbackSeed) } as React.CSSProperties}>
        {icon}
      </span>
    );
  }
  return (
    <span className={`inline-flex shrink-0 ${className}`}>{config.icon("var(--foreground)")}</span>
  );
}
