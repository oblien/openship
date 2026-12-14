"use client";

import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { useDeployment } from "@/context/DeploymentContext";
import { getPublicEndpointHosts } from "@/context/deployment/types";
import { usePlatform } from "@/context/PlatformContext";
import { serviceDisplayHost } from "@/utils/route-display";

export function ComposeChecklist() {
  const { config } = useDeployment();
  const { t } = useI18n();
  const { baseDomain } = usePlatform();
  const { services } = config;
  if (!services.length) return null;

  const copy = t.deploy.checklist;
  const exposed = services.filter((service) => service.exposed);
  const exposable = services.filter((service) => service.ports.length > 0).length;
  const builds = services.filter((service) => service.build).length;
  const envCounts = services.map((service) => Object.keys(service.environment).length);
  const variables = envCounts.reduce((total, count) => total + count, 0);
  const domains = exposed.flatMap((service) => {
    if (service.publicEndpoints?.length) {
      return getPublicEndpointHosts(service.publicEndpoints, baseDomain).map((host) => ({
        name: service.name, host,
      }));
    }
    // Older drafts store one domain on the service. Port-only services have no hostname.
    const host = serviceDisplayHost(service, { projectLabel: config.projectName ?? "", baseDomain });
    return host ? [{ name: service.name, host }] : [];
  });

  const checks = [
    {
      label: copy.servicesDetected,
      value: interpolate(copy.servicesCount, { count: String(services.length) }),
      icon: "layers",
      ok: true,
    },
    {
      label: copy.publicDomains,
      value: exposed.length
        ? interpolate(copy.exposedOf, { exposed: String(exposed.length), exposable: String(exposable) })
        : interpolate(copy.canBeExposed, { count: String(exposable) }),
      icon: "globe",
      ok: exposed.length > 0,
      warn: !exposed.length && exposable > 0,
    },
    ...(builds ? [{
      label: copy.buildServices,
      value: interpolate(copy.toBuild, { count: String(builds) }),
      icon: "layers" as const,
      ok: true,
    }] : []),
    {
      label: copy.environment,
      value: variables
        ? interpolate(copy.varsAcross, { vars: String(variables), services: String(envCounts.filter(Boolean).length) })
        : copy.noEnvVars,
      icon: "key",
      ok: variables > 0,
    },
  ] as const;

  return (
    <section aria-label={copy.title} className="@container rounded-2xl bg-card">
      <h2 className="border-b border-border/50 px-5 py-4 text-base font-semibold">{copy.title}</h2>
      <ul className="grid gap-x-6 gap-y-4 p-5 @min-[30rem]:grid-cols-2">
        {checks.map((check) => {
          const warn = "warn" in check && check.warn;
          return (
            <li key={check.label} className="flex min-w-0 items-center gap-3">
              <span className={`grid size-8 shrink-0 place-items-center rounded-xl ${
                check.ok ? "bg-success-bg text-success" : warn ? "bg-warning-bg text-warning" : "bg-muted text-muted-foreground"
              }`}>
                <Icon name={check.ok ? "check" : warn ? "alert-circle" : check.icon} className="size-4" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium">{check.label}</p>
                <p className="text-xs text-muted-foreground">{check.value}</p>
              </div>
            </li>
          );
        })}
      </ul>
      {domains.length > 0 && (
        <div className="space-y-2 border-t border-border/50 px-5 py-4">
          <h3 className="text-sm font-medium">{copy.domains}</h3>
          {domains.map(({ name, host }) => (
            <div key={`${name}/${host}`} className="flex items-center gap-2 text-sm">
              <Icon name="globe" className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{host}</span>
              <span className="ms-auto truncate text-xs text-muted-foreground">{name}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
