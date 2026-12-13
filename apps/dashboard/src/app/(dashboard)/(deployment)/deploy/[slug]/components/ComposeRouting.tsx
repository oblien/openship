"use client";

import { Icon } from "@repo/ui/icons";
import { awsComposePublic, type AwsComposeOverride } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { InternalServiceNotice } from "@/components/import-project/ComposeServices";
import { AwsComposeRouteFields } from "@/components/import-project/aws/AwsComposeRouteFields";
import { AwsComposeServiceIcon, awsComposeServiceInfo } from "@/components/import-project/aws/AwsComposeSummary";
import PublicEndpointsCard from "@/components/routing/PublicEndpointsCard";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { resolvePublicEndpointHostname } from "@/lib/public-endpoint-payload";
import { deploymentHostingRoutes } from "@/lib/deployment-dns";
import { usePlatform } from "@/context/PlatformContext";
import { Switch } from "@/components/ui/Switch";
import { Tabs } from "@/components/ui/Tabs";
import { useDeployment } from "@/context/DeploymentContext";
import { composePort, privateComposeRoute, publicComposeRoute, updateAwsComposeService } from "@/context/deployment/aws/compose";
import { useUpdateComposeService } from "@/context/deployment/use-update-compose-service";
import {
  createPublicEndpoint,
  type ComposeServiceInfo,
  type DeploymentConfig,
  type PublicEndpoint,
} from "@/context/deployment/types";
import { serviceExposedPort } from "@/utils/compose-ports";
import { normalizeSubdomain } from "@/utils/subdomain";
import { DeploymentDomains } from "./DeploymentDomains";

function serverRoutes(service: ComposeServiceInfo, project: string) {
  const defaultName = ["web", "app", "frontend"].includes(service.name)
    ? project
    : project + "-" + service.name;
  if (service.publicEndpoints?.length) return service.publicEndpoints;
  return [
    createPublicEndpoint({
      id: "primary-" + service.name,
      port: service.exposedPort || serviceExposedPort(service) || "",
      domain: service.domain || normalizeSubdomain(defaultName),
      customDomain: service.customDomain || "",
      domainType: service.domainType || "free",
    }),
  ];
}

/** Legacy service readers consume the primary endpoint as scalar fields. */
function publicServiceRoutes(endpoints: PublicEndpoint[]): Partial<ComposeServiceInfo> {
  const primary = endpoints[0];
  return {
    exposed: !!primary,
    publicEndpoints: endpoints,
    exposedPort: primary?.port,
    domain: primary?.domainType === "custom" ? undefined : primary?.domain,
    customDomain: primary?.domainType === "custom" ? primary.customDomain : undefined,
    domainType: primary?.domainType ?? "free",
  };
}

export function duplicateComposeHosts(config: DeploymentConfig, baseDomain: string) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const service of config.services) {
    if (!service.exposed) continue;
    for (const route of serverRoutes(service, config.projectName || config.repo)) {
      const host = resolvePublicEndpointHostname(route, baseDomain);
      if (!host) continue;
      if (seen.has(host)) duplicates.add(host);
      seen.add(host);
    }
  }
  return [...duplicates];
}

function ServerRoutes({ service }: { service: ComposeServiceInfo }) {
  const { config } = useDeployment();
  const update = useUpdateComposeService();
  const projectName = config.projectName || config.repo;
  const endpoints = serverRoutes(service, projectName);
  return (
    <PublicEndpointsCard
      projectName={projectName}
      endpoints={endpoints}
      hasServer
      runtimePort={service.exposedPort || serviceExposedPort(service) || ""}
      allowPortEdit
      allowRedirects
      allowWww
      saveMode="change"
      hideHeader
      portInline
      onChange={(next) => update(service.name, publicServiceRoutes(next))}
    />
  );
}

function AwsRoutes({
  name,
  choice,
  sharedPath,
  configOnly,
  change,
}: {
  name: string;
  choice: AwsComposeOverride;
  sharedPath: string;
  configOnly: boolean;
  change: (patch: Partial<AwsComposeOverride>) => void;
}) {

  const dedicated = !!choice.hostnames;
  const root = !dedicated && choice.path === "/";
  return (
    <>
      {!root && !configOnly && (
        <Tabs
          variant="pills"
          size="sm"
          ariaLabel={`Domain for ${name}`}
          tabs={[
            { key: "shared", label: "Shared path" },
            { key: "domain", label: "Custom domain" },
          ]}
          value={dedicated ? "domain" : "shared"}
          onChange={(mode) => {
            if ((mode === "domain") !== dedicated)
              change(
                mode === "domain"
                  ? { hostnames: [""], path: "/" }
                  : { hostnames: undefined, path: sharedPath },
              );
          }}
        />
      )}
      <AwsComposeRouteFields value={choice} change={change} />
      {root && <DeploymentDomains hosted configOnly={configOnly} />}
      {dedicated &&
        (configOnly ? (
          <p className="break-words text-sm">{choice.hostnames?.join(", ")}</p>
        ) : (
          <DeploymentDomains hosted configOnly={configOnly} service={name} />
        ))}
      {!root && !dedicated && (
        <p className="text-xs text-muted-foreground">
          Uses the root service’s domains. The app receives the full request path.
        </p>
      )}
    </>
  );
}

export function ComposeRouting({ configOnly }: { configOnly: boolean }) {
  const { config, updateConfig } = useDeployment();
  const { t } = useI18n();
  const { baseDomain } = usePlatform();
  const copy = t.importProject.composeServices;
  const update = useUpdateComposeService();
  const aws = config.deployTarget === "aws" && config.awsRelease?.kind === "compose";
  const plan = aws ? config.awsRelease?.compose : undefined;
  const project = config.projectName || config.repo;
  const domains = plan
    ? deploymentHostingRoutes(config).map((route) => route.hostname ?? "*.cloudfront.net")
    : [];
  const placements = Object.values(plan?.services ?? {});
  const root = awsComposePublic(plan);
  const canAddRoutes = placements.some((route) => route.target === "fargate");
  const internal = config.services.flatMap(({ name }) => {
    const choice = plan?.services[name];
    return choice && choice.target !== "fargate" ? [{ name, choice }] : [];
  });
  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h2 className="text-base font-semibold">{t.importProject.routingSection.title}</h2>
        <p className="text-sm leading-5 text-muted-foreground">
          {!aws ? (
            <>
              {copy.main.infoPart1}
              <strong className="text-foreground">{copy.main.infoBold}</strong>
              {copy.main.infoPart2}
            </>
          ) : canAddRoutes ? (
            "Turn on public HTTPS for each service that needs a domain or path. Leave internal services private."
          ) : root ? (
            "Review which domains and paths send traffic to each public service."
          ) : (
            "All services in this stack are private. They can communicate internally without a public URL."
          )}
        </p>
        {aws && configOnly && !config.savedDraft && (
          <p className="text-xs text-muted-foreground">Saved changes take effect on the next full deployment.</p>
        )}
      </header>
      {config.services.map((service) => {
        const { name } = service;
        const choice = plan?.services[name];
        if (choice && choice.target !== "fargate") return null;
        const exposed = aws ? choice?.path !== undefined : !!service.exposed;
        const canPublish = aws ? choice?.target === "fargate" : service.ports.length > 0;
        const showSwitch = canPublish;
        const padding = !showSwitch ? "pe-5" : aws ? "pe-20 @sm:pe-44" : "pe-20";
        const route = publicComposeRoute(name, root, composePort(service));
        const change = (patch: Partial<AwsComposeOverride>) => {
          updateConfig((current) => {
            const existing = current.awsRelease?.compose?.services[name];
            return existing
              ? updateAwsComposeService(current, name, { ...existing, ...patch })
              : {};
          });
        };
        const toggle = (enabled: boolean) => {
          if (!aws) {
            return update(
              name,
              enabled ? publicServiceRoutes(serverRoutes(service, project)) : { exposed: false },
            );
          }
          change(enabled ? route : privateComposeRoute);
        };
        const hostnames = !exposed
          ? []
          : choice
            ? (choice.hostnames ?? domains).map(
                (host) => host && (choice.path === "/" ? host : host + choice.path),
              )
            : serverRoutes(service, project).map((route) =>
                resolvePublicEndpointHostname(route, baseDomain),
              );
        const port = choice && (exposed ? choice.port : route.port);
        const summary = [
          exposed ? copy.status.public : copy.status.private,
          ...hostnames,
          choice ? (port ? `Container port ${port}` : "No port selected") : service.ports.join(", "),
        ]
          .filter(Boolean)
          .join(" · ");
        const title = (
          <span className="flex min-w-0 items-center gap-3">
            {choice ? <AwsComposeServiceIcon service={choice} /> : (
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted/60">
                <Icon name={exposed ? "globe" : "lock"} className="size-4" />
              </span>
            )}
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold">{name}</span>
              <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]" title={summary}>
                {summary}
              </span>
            </span>
          </span>
        );
        return (
          <section key={name} data-compose-service={name} aria-label={name} className="@container relative rounded-2xl bg-card">
            {showSwitch && (
              <div className="absolute end-5 top-6 z-10 flex items-center gap-3">
                {aws && <span className="hidden text-sm @sm:inline">Public HTTPS</span>}
                <Switch
                  checked={exposed}
                  onChange={toggle}
                  ariaLabel={
                    aws ? `Public HTTPS route for ${name}` : `${copy.domain.publicDomain} · ${name}`
                  }
                />
              </div>
            )}
            {exposed && canPublish ? (
              <details open>
                <DisclosureSummary className={`p-4 ps-5 ${padding} [&>svg]:order-last [&>svg]:ms-auto`}>
                  {title}
                </DisclosureSummary>
                <div className="space-y-4 border-t border-border/40 p-4 sm:p-5">
                  {choice ? (
                    <AwsRoutes
                      name={name}
                      choice={choice}
                      change={change}
                      sharedPath={route.path}
                      configOnly={configOnly}
                    />
                  ) : (
                    <ServerRoutes service={service} />
                  )}
                </div>
              </details>
            ) : (
              <div className={`p-4 ps-5 ${padding}`}>{title}</div>
            )}
            {!canPublish && !aws && !!service.expose?.length && (
              <div className="px-5 pb-4">
                <InternalServiceNotice exposedPorts={service.expose} />
              </div>
            )}
          </section>
        );
      })}
      {internal.length > 0 && (
        <section aria-label="Internal services" className="divide-y divide-border/50 rounded-2xl bg-card px-5">
          <h3 className="flex items-center gap-2 py-4 text-sm font-medium">
            <Icon name="lock" className="size-4 text-muted-foreground" />
            Internal services
          </h3>
          {internal.map(({ name, choice }) => (
            <div key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
              <span className="flex min-w-0 items-center gap-3 text-sm font-medium">
                <AwsComposeServiceIcon service={choice} />
                <span className="truncate">{name}</span>
              </span>
              <span className="text-xs text-muted-foreground">{awsComposeServiceInfo(choice).label}</span>
            </div>
          ))}
        </section>
      )}
      {root && (
        <p className="text-sm leading-5 text-muted-foreground">
          Public requests go through Amazon CloudFront and one load balancer to the HTTP ports you selected.
        </p>
      )}
    </div>
  );
}
