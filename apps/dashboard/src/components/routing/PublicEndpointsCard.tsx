"use client";

import { DomainRouteList } from "./DomainRouteList";

import { RouteProtectionButton } from "./RouteProtectionButton";
import { useOptionalDeployment } from "@/context/DeploymentContext";
import React from "react";
import { RoutingSettingsCard } from "@/components/routing/RoutingSettingsCard";
import { WwwDomainControls } from "./WwwDomainControls";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { PublicEndpoint } from "@/context/deployment/types";
import { createPublicEndpoint } from "@/context/deployment/types";
import { useDefaultDomainType } from "@/context/CloudContext";
import { usePlatform } from "@/context/PlatformContext";
import { resolvePublicEndpointHostname } from "@/lib/public-endpoint-payload";

interface PublicEndpointsCardProps {
  projectName: string;
  projectId?: string;
  endpoints: PublicEndpoint[];
  hasServer: boolean;
  runtimePort: string;
  allowPortEdit?: boolean;
  onChange: (endpoints: PublicEndpoint[], runtimePort?: string) => void;
  saveMode?: "change" | "explicit";
  /** Drop the card chrome + "Domain" header (when the parent already labels this
   *  section, e.g. the wizard's "Public domain" toggle). The add-domain "+" moves
   *  next to Free/Custom. */
  hideHeader?: boolean;
  /** Place each route's exposed-port field to the right of its domain input. */
  portInline?: boolean;
  /** Hide each route's internal Free/Custom toggle — for callers that drive the
   *  domain type from their own outer control (e.g. the migrate wizard). */
  hideTypeToggle?: boolean;
  /** Preserve discovered path routing while editing imported proxy endpoints. */
  preserveProxyPaths?: boolean;
  /** Allow removing EVERY domain (down to zero = internal-only). Off by default so
   *  deploy/migrate flows keep ≥1 route; the project domains tab opts in so a user
   *  can delete their only/last domain and re-add one. */
  allowRemoveAll?: boolean;
  /** Offer the shared apex/www choice, including headerless service editors. */
  allowWww?: boolean;
  /**
   * Offer the per-endpoint "Redirect to" control (a hostname answers a 30x to
   * another of the project's hostnames instead of serving). Off by default; the
   * caller opts in where it applies. Opt in only when the destination preserves the complete request URL.
   */
  allowRedirects?: boolean;
  /** Saved routes outside this editor's domain pair, still owned by this project. */
  redirectTargets?: string[];
  /** Container ports available to a saved service route. */
  ports?: string[];
  /**
   * Hostnames already known to sit behind external ingress (TLS terminates
   * upstream, e.g. a Cloudflare Tunnel). Password protection can never apply
   * there — route apply rejects it — so the protection dialog shows the
   * "not supported" notice instead of the password form. The deploy wizard
   * passes the project's domain rows; other callers omit it and behave as
   * before. Entries are lowercased hostnames; the endpoint's hostname
   * resolves lowercased too, so the match is case-insensitive.
   */
  externalIngressHostnames?: ReadonlySet<string>;
}

const PublicEndpointsCard: React.FC<PublicEndpointsCardProps> = ({
  projectName,
  projectId,
  endpoints,
  hasServer,
  runtimePort,
  allowPortEdit = true,
  onChange,
  saveMode = "change",
  hideHeader = false,
  portInline = false,
  hideTypeToggle = false,
  preserveProxyPaths = false,
  allowRemoveAll = false,
  allowWww = false,
  allowRedirects = false,
  redirectTargets: additionalRedirectTargets = [],
  ports,
  externalIngressHostnames,
}) => {
  const { t } = useI18n();
  const deployment = useOptionalDeployment();
  const { baseDomain, selfHosted } = usePlatform();
  const w = t.widgets.routing.publicEndpoints;
  const hasMultipleEndpoints = endpoints.length > 1;
  const primaryId = endpoints.find((endpoint) => !endpoint.redirectTo)?.id;
  const newEndpointDomainType = useDefaultDomainType();

  /** Shared with the project Domains tab — one answer for "which host is this?". */
  const endpointHostname = (endpoint: PublicEndpoint): string =>
    resolvePublicEndpointHostname(endpoint, baseDomain);

  const normalizeEndpointForMode = (
    endpoint: PublicEndpoint,
    linkedRuntimePort = runtimePort,
  ): PublicEndpoint =>
    hasServer
      ? {
          ...endpoint,
          port: endpoint.port || linkedRuntimePort || "",
          targetPath: preserveProxyPaths ? endpoint.targetPath : "",
        }
      : {
          ...endpoint,
          port: "",
          targetPath: endpoint.targetPath || "/",
        };

  const commitEndpoints = (nextEndpoints: PublicEndpoint[], nextRuntimePort = runtimePort) => {
    onChange(nextEndpoints, hasServer ? nextRuntimePort : undefined);
  };

  const handleEndpointChange = (endpointId: string, updates: Partial<PublicEndpoint>) => {
    const isPrimaryEndpoint = primaryId === endpointId;
    const nextRuntimePort =
      hasServer && isPrimaryEndpoint && typeof updates.port === "string"
        ? updates.port || runtimePort
        : runtimePort;

    commitEndpoints(
      endpoints.map((endpoint) =>
        endpoint.id === endpointId
          ? normalizeEndpointForMode({ ...endpoint, ...updates }, nextRuntimePort)
          : endpoint,
      ),
      nextRuntimePort,
    );
  };

  const handleAddEndpoint = () => {
    const lastEndpoint = endpoints[endpoints.length - 1];
    const domainType = hideTypeToggle
      ? (lastEndpoint?.domainType ?? newEndpointDomainType)
      : newEndpointDomainType;
    const endpoint = normalizeEndpointForMode(
      createPublicEndpoint(hasServer
        ? { port: lastEndpoint?.port || runtimePort || "", domainType }
        : { targetPath: lastEndpoint?.targetPath || "/", domainType }),
    );
    commitEndpoints([...endpoints, endpoint]);
    return endpoint.id;
  };

  const handleRemoveEndpoint = (endpointId: string) => {
    // With allowRemoveAll the last domain can go → 0 (internal-only); otherwise
    // keep ≥1 (deploy/migrate flows need a target).
    if (endpoints.length <= (allowRemoveAll ? 0 : 1)) {
      return;
    }

    const nextEndpoints = endpoints.filter((endpoint) => endpoint.id !== endpointId);
    const nextRuntimePort =
      hasServer && endpoints[0]?.id === endpointId
        ? nextEndpoints[0]?.port || runtimePort || ""
        : runtimePort;

    const removedHost = endpoints.find((endpoint) => endpoint.id === endpointId);
    const host = removedHost ? endpointHostname(removedHost) : "";
    const connections = deployment?.config.routingDnsConnections;
    if (deployment && connections?.[host] && !nextEndpoints.some(row => endpointHostname(row) === host)) {
      const remaining = { ...connections };
      delete remaining[host];
      deployment.updateConfig({ routingDnsConnections: remaining });
    }
    commitEndpoints(
      nextEndpoints.map((endpoint) =>
        endpoint.redirectTo === host
          ? { ...endpoint, redirectTo: "", redirectStatus: undefined }
          : endpoint,
      ),
      nextRuntimePort,
    );
  };

  const describeEndpointTarget = (endpoint: PublicEndpoint) => {
    if (endpoint.redirectTo)
      return interpolate(w.redirectSummary, { hostname: endpoint.redirectTo });
    if (hasServer) {
      const mappedPort = endpoint.port || runtimePort || "";
      const target = mappedPort ? interpolate(w.mappedToPort, { port: mappedPort }) : w.noPortYet;
      return preserveProxyPaths && endpoint.targetPath
        ? `${target} · ${endpoint.exact ? "= " : ""}${endpoint.targetPath}`
        : target;
    }

    return interpolate(w.mappedTo, { path: endpoint.targetPath || "/" });
  };

  const endpointSummary = (endpoint: PublicEndpoint) => {
    const host = endpointHostname(endpoint);
    if (endpoint.redirectTo) return `${host} → ${endpoint.redirectTo}`;
    if (!host) return describeEndpointTarget(endpoint);
    return preserveProxyPaths && endpoint.targetPath
      ? `${host} ${endpoint.exact ? "= " : ""}${endpoint.targetPath}`
      : host;
  };

  const renderProtection = (endpoint: PublicEndpoint) => deployment && (
    <RouteProtectionButton
      hostname={endpointHostname(endpoint)}
      projectId={deployment.config.projectId}
      unsupported={!selfHosted || deployment.config.deployTarget === "cloud" || deployment.config.deployTarget === "cluster" || endpoint.domainType !== "custom" || endpointHostname(endpoint).startsWith("*.") || (externalIngressHostnames?.has(endpointHostname(endpoint)) ?? false)}
      draft={endpoint.protectionDraft}
      onDraftChange={(protectionDraft) => handleEndpointChange(endpoint.id, { protectionDraft })}
    />
  );

  const renderRoutingCard = (endpoint: PublicEndpoint, actionSlot?: React.ReactNode) => {
    const resolvedUrl =
      endpoint.domainType === "custom" &&
      endpoint.customDomain &&
      !endpoint.customDomain.startsWith("*.")
        ? `https://${endpoint.customDomain}`
        : null;
    const readOnlyTarget =
      !allowPortEdit && !endpoint.redirectTo
        ? {
            label: hasServer ? w.exposedPort : w.staticPath,
            value: hasServer ? endpoint.port || runtimePort || w.auto : endpoint.targetPath || "/",
            icon: hasServer ? ("port" as const) : ("path" as const),
          }
        : undefined;

    // Redirect targets are the project's other serving hostnames. A closed list, so a
    // redirect can never point off-site; an endpoint with no hostname yet (freshly
    // added row) isn't offerable as a target.
    const redirectTargets = allowRedirects
      ? [...new Set([
          ...endpoints.filter((other) => other.id !== endpoint.id && !other.redirectTo).map(endpointHostname),
          ...additionalRedirectTargets,
        ])].filter((host) => host && host !== endpointHostname(endpoint) && !host.startsWith("*."))
      : [];

    return (
      <RoutingSettingsCard
        projectId={projectId ?? deployment?.config.projectId}
        serverId={projectId ? undefined : deployment?.config.serverId}
        projectName={projectName}
        domain={endpoint.domain}
        customDomain={endpoint.customDomain}
        domainType={endpoint.domainType}
        targetMode={hasServer ? "proxy" : "static"}
        targetPath={hasServer ? undefined : endpoint.targetPath}
        exposedPort={hasServer ? endpoint.port : undefined}
        ports={ports}
        readOnlyTarget={readOnlyTarget}
        liveUrl={resolvedUrl}
        actionSlot={<>{!hasMultipleEndpoints && renderProtection(endpoint)}{actionSlot}</>}
        portInline={portInline}
        compactProviders={hideHeader || hasMultipleEndpoints}
        hideTypeToggle={hideTypeToggle}
        redirect={
          redirectTargets.length > 0
            ? {
                to: endpoint.redirectTo ?? "",
                status: endpoint.redirectStatus ?? 301,
                targets: redirectTargets,
                onChange: ({ to, status }) =>
                  handleEndpointChange(endpoint.id, {
                    redirectTo: to,
                    redirectStatus: to ? status : undefined,
                  }),
              }
            : undefined
        }
        onDomainChange={(value) => handleEndpointChange(endpoint.id, { domain: value })}
        onCustomDomainChange={(value) => handleEndpointChange(endpoint.id, { customDomain: value })}
        onDomainTypeChange={(value) => handleEndpointChange(endpoint.id, { domainType: value })}
        onExposedPortChange={
          hasServer && allowPortEdit && !endpoint.redirectTo
            ? (value) => handleEndpointChange(endpoint.id, { port: value })
            : undefined
        }
        onTargetPathChange={
          !hasServer && allowPortEdit && !endpoint.redirectTo
            ? (value) => handleEndpointChange(endpoint.id, { targetPath: value })
            : undefined
        }
        saveMode={saveMode}
      />
    );
  };

  const wwwControls = allowWww && (
    <WwwDomainControls
      endpoints={endpoints}
      allowRedirects={allowRedirects}
      onChange={(next) => {
        const connections = deployment?.config.routingDnsConnections;
        if (deployment && connections) {
          const before = new Set(endpoints.map(endpointHostname));
          const after = new Set(next.map(endpointHostname));
          const updated = { ...connections };
          for (const host of before) if (!after.has(host)) delete updated[host];
          for (const host of after) {
            if (before.has(host)) continue;
            const sibling = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
            const source = connections[sibling];
            if (source) updated[host] = typeof source === "string" ? source : source.credentialId;
          }
          deployment.updateConfig({ routingDnsConnections: updated });
        }
        commitEndpoints(next, next.find((endpoint) => !endpoint.redirectTo)?.port || runtimePort);
      }}
    />
  );

  return (
    <DomainRouteList routes={endpoints} primaryId={primaryId} hideHeader={hideHeader} allowRemoveAll={allowRemoveAll}
      onAdd={handleAddEndpoint} onRemove={handleRemoveEndpoint}
      title={endpoint => endpoint.redirectTo ? w.redirectDomain : undefined}
      target={describeEndpointTarget} summary={endpointSummary} rowAction={renderProtection} editor={renderRoutingCard}>
      {wwwControls}
    </DomainRouteList>
  );
};

export default PublicEndpointsCard;
