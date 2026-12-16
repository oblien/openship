"use client";

import { isServicesFramework } from "@repo/core";
import { ProjectIllustration } from "@repo/ui/illustrations";
import { getFrameworkConfig } from "@/components/import-project/Frameworks";

/** Fallback identity after a project icon or catalog logo, shared by project rows
 * and deployment history. A missing framework never implies a static site. */
export function ProjectStackIcon({
  framework,
  serviceDeploymentMode,
  className = "size-6",
}: {
  framework?: string | null;
  serviceDeploymentMode?: "services" | "single";
  className?: string;
}) {
  const config = getFrameworkConfig(framework ?? "");
  const stack =
    isServicesFramework(framework) ||
    (config.id === "unknown" && serviceDeploymentMode === "services");
  if (stack || config.id === "unknown") {
    return <ProjectIllustration kind={stack ? "services" : "app"} className={className} />;
  }
  return (
    <span className={`inline-flex shrink-0 ${className}`}>{config.icon("var(--foreground)")}</span>
  );
}
