import { Icon } from "@repo/ui/icons";
import type { DeploymentDestination } from "@/lib/cloud-providers";
import { ServiceLabel } from "@/components/marketing/service-label";
import { RepositoryLabel } from "./repository-label";
import { ServiceBranches } from "./service-branches";

export function DeploymentDiagram({
  runtime,
  resources,
}: Pick<DeploymentDestination, "runtime" | "resources">) {
  return (
    <div className="cloud-graph" dir="ltr">
      <div className="cloud-source">
        <RepositoryLabel />
        <span>
          <Icon name="git-branch" size={14} aria-hidden="true" /> main
        </span>
      </div>
      <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true">
        <path d="M300 0V60" />
      </svg>
      <div className="cloud-runtime">
        <ServiceLabel service={runtime} />
      </div>
      <ServiceBranches count={resources.length} />
      <ul className="cloud-resources">
        {resources.map((service) => (
          <li key={service.name}>
            <ServiceLabel service={service} />
          </li>
        ))}
      </ul>
    </div>
  );
}
