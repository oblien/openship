import { useDeployment } from "@/context/DeploymentContext";
import { MonorepoDomains } from "@/components/import-project/MonorepoDomains";
import DomainSettings from "./DomainSettings";
import { HostedDomainPicker } from "@/components/domains/HostedDomainPicker";
import { projectEnvironmentHref } from "@/context/project-environments";
import Link from "next/link";
import { DomainRouteList } from "@/components/routing/DomainRouteList";
import { activeHostingRoutes, deploymentHostingRoutes, hostingRouteIssue, updateHostingRoutes } from "@/lib/deployment-dns";
import { randomUUID } from "@/lib/random-uuid";
import type { HostingRouteDraft } from "@/context/deployment/types";
import { useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { AppLogo } from "@/components/AppLogo";

export function DeploymentDomains({
  hosted,
  configOnly,
  service,
}: {
  hosted: boolean;
  configOnly: boolean;
  service?: string;
}) {
  const { config, updateConfig } = useDeployment();
  const { t } = useI18n();
  if (hosted) {
    const copy = t.projectSettings.hostingDomains;
    const workerCredentialId = config.deployTarget === "cloudflare" ? config.cloudflareRelease?.credentialId : undefined;
    if (config.deployTarget === "cloudflare" && !workerCredentialId && !configOnly) return null;
    const providerLabel = workerCredentialId ? "Cloudflare Workers" : "Amazon CloudFront";
    const providerAddress = workerCredentialId ? "*.workers.dev" : "*.cloudfront.net";
    const routes = deploymentHostingRoutes(config, service);
    const compact = config.awsRelease?.kind === "compose" || routes.length > 1;
    const mark = compact ? "size-6 rounded-md" : "size-10 rounded-xl";
    const allRoutes = activeHostingRoutes(config);
    function editRoutes(edit: (previous: HostingRouteDraft[]) => HostingRouteDraft[]) {
      updateConfig((current) => updateHostingRoutes(
        current, edit(deploymentHostingRoutes(current, service)), service,
      ));
    }
    function setRoute(next: HostingRouteDraft) {
      editRoutes(previous => previous.map(route => route.id === next.id ? next : route));
    }
    return (
      <section aria-label={t.autoDns.zonePicker.zone} className="space-y-4">
        {!configOnly && (
          <DomainRouteList
            hideHeader={config.awsRelease?.kind === "compose"}
            routes={routes}
            primaryId={routes[0].id}
            onAdd={() => {
              const id = randomUUID();
              editRoutes((previous) => [...previous, { id, hostname: "" }]);
              return id;
            }}
            onRemove={(id) => editRoutes((previous) => previous.filter((route) => route.id !== id))}
            title={(route) =>
              route.hostname || (route.hostname === undefined ? providerLabel : undefined)
            }
            target={(route) =>
              route.hostname === undefined ? providerAddress : providerLabel
            }
            summary={(route) => {
              if (route.hostname === undefined) return providerAddress;
              if (!route.hostname) return t.autoDns.zonePicker.chooseDomain;
              const issue = hostingRouteIssue(route, allRoutes);
              if (issue === "duplicate") return t.autoDns.zonePicker.duplicate;
              return issue ? copy.invalidHostname : providerLabel;
            }}
            editor={(route, actions) => {
              const issue = hostingRouteIssue(route, allRoutes);
              return (
                <div className="space-y-3">
                  <HostedDomainPicker
                    route={route}
                    routes={allRoutes}
                    onChange={setRoute}
                    compact={compact}
                    actions={actions}
                    workerCredentialId={workerCredentialId}
                    includedAddress={
                      !service && route.id === routes[0].id
                        ? {
                            label: compact && !workerCredentialId ? "CloudFront" : providerLabel,
                            suffix: providerAddress,
                            icon: workerCredentialId ? (
                              <InfrastructureProviderLogo providerId="cloudflare" large className={mark} />
                            ) : (
                              <AppLogo
                                src="/provider-logos/aws-cloudfront.svg"
                                className={`shrink-0 ${mark}`}
                              />
                            ),
                            selected: route.hostname === undefined,
                            onSelect: () => setRoute({ id: route.id }),
                          }
                        : undefined
                    }
                    projectId={config.projectId}
                  />
                  {route.hostname && !issue && !route.dnsCredentialId && !workerCredentialId && (
                    <p className="text-xs text-muted-foreground">{copy.deployCertificate}</p>
                  )}
                </div>
              );
            }}
          />
        )}
        {config.savedDraft && configOnly && (
          <p className="text-sm text-muted-foreground">
            Choose the included address or connect a custom domain when you deploy.
          </p>
        )}
        {config.projectId && !config.savedDraft && (
          <Link
            href={projectEnvironmentHref(config.projectId, "domains")}
            className="text-sm font-medium hover:underline"
          >
            {t.projects.sidebar.tabs.domains}
          </Link>
        )}
      </section>
    );
  }
  if (config.projectType === "monorepo" && config.serviceDeploymentMode !== "single") {
    return <MonorepoDomains />;
  }

  return (
    <DomainSettings
      serverId={config.serverId}
      projectId={config.projectId}
      projectName={config.projectName}
      endpoints={config.publicEndpoints}
      hasServer={config.options.hasServer}
      runtimePort={config.options.productionPort}
      setEndpoints={(publicEndpoints, nextRuntimePort) =>
        updateConfig({
          publicEndpoints,
          ...(nextRuntimePort !== undefined
            ? {
                options: {
                  ...config.options,
                  productionPort: nextRuntimePort,
                },
              }
            : {}),
        })
      }
      noPublicRoute={config.noPublicRoute ?? false}
      setNoPublicRoute={(noPublicRoute) => updateConfig({ noPublicRoute })}
    />
  );
}
