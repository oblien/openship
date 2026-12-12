import type { ProjectLifecycleOperation } from "@repo/core";
import { projectEnvironmentHref } from "@/context/project-environments";
import { encodeProjectSlug } from "@/utils/repoSlug";

/** Project and service shortcuts both point to the current routing operation.
 * Only an undeployed stack needs the wizard. */
export function awsRoutingAction(
  project: {
    id: string;
    activeDeploymentId?: string | null;
    lifecycleOperation?: ProjectLifecycleOperation | null;
  },
  service?: string,
) {
  const { id, activeDeploymentId, lifecycleOperation } = project;
  const domains = projectEnvironmentHref(id, "domains");
  if (routingProgress(lifecycleOperation) === "running") {
    return { href: domains, label: "View routing progress", updating: true };
  }
  const query = new URLSearchParams({ edit: "routing" });
  if (service) query.set("service", service);
  return {
    href: activeDeploymentId ? domains + "?" + query : awsComposeEditor(id, "routing", service),
    label: service ? "Edit routing" : "Set up routing",
    updating: false,
  };
}

/** Open the saved stack without rescanning a branch. */
export function awsComposeEditor(id: string, step: "routing" | "configuration", service?: string) {
  const query = new URLSearchParams({ projectId: id, step });
  if (step === "configuration") query.set("mode", "config");
  if (service) query.set("service", service);
  return `/deploy/${encodeProjectSlug(id)}?${query}`;
}

/** A route change can outlive the editor. Allow a minute beyond the adapter timeout. */
export function routingProgress(operation?: ProjectLifecycleOperation | null) {
  if (operation?.kind !== "routing" || operation.status !== "running") return;
  return operation.checkedAt && Date.now() - Date.parse(operation.checkedAt) > 46 * 60_000
    ? "expired"
    : "running";
}
