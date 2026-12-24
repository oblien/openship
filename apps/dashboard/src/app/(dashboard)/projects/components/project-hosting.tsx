import { providerImportLabel, COMPUTE_PROVIDERS, isHostedTarget } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { Logo } from "@/components/logo";
import { InfrastructureProviderLogo, hasInfrastructureLogo } from "@/components/servers/InfrastructureProviderLogo";
import type { Project } from "@/constants/mock";
import type { Dictionary } from "@/i18n";

/** Keep the project's own icon separate from the destination that runs it. */
export function getHostingLabel(
  { deployTarget, serverName, serverProvider, providerImport }: Pick<Project, "deployTarget" | "serverName" | "serverProvider" | "providerImport">,
  t: Dictionary,
) {
  const labels = t.projects.hosting;
  if (providerImport) {
    return {
      icon: <InfrastructureProviderLogo providerId={providerImport.provider} className="size-5" />,
      label: providerImportLabel(providerImport.kind),
    };
  }
  if (isHostedTarget(deployTarget)) {
    return {
      icon: <InfrastructureProviderLogo providerId={deployTarget} className="size-5" />,
      label: deployTarget === "aws" ? labels.aws : COMPUTE_PROVIDERS.cloudflare.label,
    };
  }

  const iconClass = "size-4 shrink-0";
  switch (deployTarget) {
    case "server":
      return {
        icon: serverProvider && hasInfrastructureLogo(serverProvider)
          ? <InfrastructureProviderLogo providerId={serverProvider} className="size-5" />
          : <Icon name="server" className={iconClass} />,
        label: serverName || labels.server,
      };
    case "cloud":
      return { icon: <Logo size={16} />, label: t.projects.filters.cloud };
    case "cluster":
      return { icon: <Icon name="network" className={iconClass} />, label: labels.cluster };
    case "local":
      return { icon: <Icon name="hard-drive" className={iconClass} />, label: labels.local };
    default:
      return null;
  }
}
