"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import React from "react";
import { useDeployment } from "@/context/DeploymentContext";
import { getPublicEndpointHosts, usesServiceDeployment } from "@/context/deployment/types";
import { publicAwsServices } from "@/context/deployment/aws/compose";
import { usePlatform } from "@/context/PlatformContext";
import { getFrameworkConfig } from "@/components/import-project/Frameworks";
import { activeHostingRoutes, selectedHostingDomains } from "@/lib/deployment-dns";
import { isProviderManagedRelease, STACKS } from "@repo/core";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import {
  describeBuildStrategy,
  resolveBuildLocation,
} from "@/components/import-project/deploy-target-label";

function BuildSummary({
  destination,
  showBuildLocation = true,
}: {
  destination?: React.ReactNode;
  showBuildLocation?: boolean;
}) {
  const { config } = useDeployment();
  const { t } = useI18n();
  const { baseDomain, deployMode } = usePlatform();
  const isMonorepo = config.projectType === "monorepo" && config.serviceDeploymentMode !== "single";
  const isServices = usesServiceDeployment(config) || isMonorepo;
  const isApp =
    config.projectType === "app" ||
    ((config.projectType === "services" || config.projectType === "monorepo") && !isServices);
  const isDocker = config.projectType === "docker";

  const fw = isApp ? getFrameworkConfig(config.framework) : null;
  const stackDef = STACKS[config.framework as keyof typeof STACKS];

  const services = isMonorepo
    ? (config.monorepoApps ?? []).filter((app) => app.enabled)
    : config.services || [];
  const compose = config.deployTarget === "aws" && config.awsRelease?.kind === "compose"
    ? config.awsRelease.compose
    : undefined;
  // Compose routes are opt-in. Monorepo apps are public by default.
  const publicCount = compose
    ? publicAwsServices(compose).length
    : services.filter((service) => service.exposed ?? isMonorepo).length;
  const buildLocation =
    config.deployTarget === "aws" || config.deployTarget === "cloudflare"
      ? {
          label: describeBuildStrategy(config, t),
          icon: config.deployTarget === "aws" ? <InfrastructureProviderLogo providerId="aws" className="size-5" /> : <UiIcon name="docker" className="size-4" />,
        }
      : resolveBuildLocation({ ...config, deployMode }) === "local"
        ? {
            label: t.deploy.buildSummary.localMachine,
            icon: <UiIcon name="monitor" className="size-3.5 text-muted-foreground" />,
          }
        : config.deployTarget === "cloud"
          ? {
              label: t.deploy.buildSummary.cloud,
              icon: <UiIcon name="cloud" className="size-3.5 text-muted-foreground" />,
            }
          : {
              label: t.deploy.buildSummary.server,
              icon: <UiIcon name="cloud" className="size-3.5 text-muted-foreground" />,
            };
  const copy = t.deploy.buildSummary;
  const commands = [
    [copy.install, config.options.installCommand],
    [copy.build, config.options.buildCommand],
    [copy.output, config.cloudflareRelease?.kind === "node" ? undefined : config.options.outputDirectory],
  ].filter((row): row is [string, string] => !!row[1]);

  const hosts = getPublicEndpointHosts(config.publicEndpoints, baseDomain);
  const route = compose
    ? activeHostingRoutes(config).map(route => route.hostname ?? "CloudFront HTTPS").join(", ")
    : isProviderManagedRelease(config)
      ? selectedHostingDomains(config).map(route => route.hostname).join(", ") || (config.deployTarget === "cloudflare" ? "*.workers.dev" : "CloudFront HTTPS")
      : config.noPublicRoute
        ? t.deploy.domainSettings.routeNoneLabel
        : (hosts[0] ?? "—") +
          (hosts.length > 1
            ? interpolate(copy.extraMore, { count: String(hosts.length - 1) })
            : "");
  const items: { label: string; value: string; icon: React.ReactNode }[] = [];
  if (isApp) {
    items.push({
      label: copy.framework,
      value: fw?.name ?? stackDef?.name ?? copy.app,
      icon: fw ? fw.icon("var(--foreground)") : <UiIcon name="window" className="size-4" />,
    });
  } else if (!isMonorepo) {
    items.push({
      label: isServices ? copy.stack : copy.runtime,
      value: config.projectType === "services" ? "Docker Compose" : stackDef?.name || "Docker",
      icon: <UiIcon name={isDocker || isServices ? "docker" : "window"} className="size-4" />,
    });
  }
  if (isServices) {
    items.push({
      label: copy.services,
      value: interpolate(copy.servicesValue, {
        total: String(services.length),
        exposed: String(publicCount),
      }),
      icon: <UiIcon name="layers" className="size-4" />,
    });
  }
  if (!isServices || (compose && publicCount)) {
    items.push({
      label: copy.domain,
      value: route,
      icon: <UiIcon name="globe" className="size-4" />,
    });
  }
  if (showBuildLocation && ((isApp && config.options.hasBuild) || (compose && config.services.some(service => service.build))))
    items.push({ label: copy.buildLocation, value: buildLocation.label, icon: buildLocation.icon });
  if (isDocker && config.options.productionPort)
    items.push({
      label: copy.port,
      value: String(config.options.productionPort),
      icon: <UiIcon name="hash" className="size-4" />,
    });

  const facts = (
    <span className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 text-sm">
      {items.map(({ label, value, icon }) => (
        <span key={label} className="inline-flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
          >
            {icon}
          </span>
          <span className="sr-only">{label} </span>
          <span className="break-words [overflow-wrap:anywhere]">{value}</span>
        </span>
      ))}
    </span>
  );
  return (
    <section aria-label={copy.title} className="min-w-0 rounded-2xl bg-card">
      {destination ?? <h2 className="px-4 pt-3 text-sm font-semibold">{copy.title}</h2>}
      <div className={`px-4 py-3 ${destination ? "border-t border-border/50" : ""}`}>
        {isApp && commands.length > 0 ? (
          <details>
            <DisclosureSummary className="justify-between py-0 text-sm" valueLabel={t.importProject.buildSettings.buildSettingsTitle}>
              {facts}
            </DisclosureSummary>
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border-t border-border/50 pt-3 text-xs">
              {commands.map(([label, value]) => (
                <React.Fragment key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="font-mono [overflow-wrap:anywhere]">{value}</dd>
                </React.Fragment>
              ))}
            </dl>
          </details>
        ) : (
          facts
        )}
      </div>
    </section>
  );
}

export default React.memo(BuildSummary);
