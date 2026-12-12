"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import { RouteProtectionButton } from "./RouteProtectionButton";
import { useOptionalDeployment } from "@/context/DeploymentContext";
import React, { useState } from "react";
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

  // With multiple domains, collapse each into a compact row so the list isn't
  // a huge stack of full forms — click a row to expand its editor. A single
  // route keeps the full inline form (nothing to collapse).
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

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
    commitEndpoints([
      ...endpoints,
      normalizeEndpointForMode(
        createPublicEndpoint(
          hasServer
            ? {
                port: lastEndpoint?.port || runtimePort || "",
                domainType,
              }
            : {
                targetPath: lastEndpoint?.targetPath || "/",
                domainType,
              },
        ),
      ),
    ]);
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

  if (endpoints.length === 0) {
    // No domains. With allowRemoveAll this is a valid state (internal-only) — keep
    // an "add domain" affordance so the user can add one back; otherwise render
    // nothing (the parent owns the empty case).
    if (!allowRemoveAll) return null;
    return (
      <button
        type="button"
        onClick={handleAddEndpoint}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-background/40 px-4 py-3 text-sm font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
      >
        <UiIcon name="plus" className="size-4" />
        {w.addDomain}
      </button>
    );
  }

  const addButton = (
    <button
      type="button"
      onClick={handleAddEndpoint}
      aria-label={w.addDomain}
      title={w.addDomain}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl border border-border/50 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
    >
      <UiIcon name="plus" className="size-4" />
    </button>
  );

  // Trash control for the single-endpoint layouts (the multi-endpoint rows carry
  // their own). Only meaningful when allowRemoveAll lets the last domain go → 0.
  const removeButton = (endpointId: string) => (
    <button
      type="button"
      onClick={() => handleRemoveEndpoint(endpointId)}
      aria-label={w.remove}
      title={w.remove}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl border border-border/50 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
    >
      <UiIcon name="trash" className="size-4" />
    </button>
  );

  const wwwControls = allowWww && (
    <WwwDomainControls
      endpoints={endpoints}
      allowRedirects={allowRedirects}
      onChange={(next) => commitEndpoints(next, next.find((endpoint) => !endpoint.redirectTo)?.port || runtimePort)}
    />
  );

  // Headerless: no card chrome, no "Domain" header — the parent labels the
  // section. A single route leads with Free/Custom + the add "+" on its right;
  // multiple routes keep the collapsed rows and add via the bottom button.
  if (hideHeader) {
    return (
      <div className="space-y-3">
        {hasMultipleEndpoints ? (
          <>
            {endpoints.map((endpoint, index) => {
              const isOpen = expandedIds.has(endpoint.id);
              const summary = endpointSummary(endpoint);
              return (
                <div key={endpoint.id} className="rounded-xl bg-background overflow-hidden">
                  <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <button
                      type="button"
                      onClick={() => toggleExpanded(endpoint.id)}
                      aria-expanded={isOpen}
                      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-start focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <UiIcon
                        name="chevron-down"
                        className={`size-4 shrink-0 text-muted-foreground transition-transform ${isOpen ? "" : "-rotate-90"}`}
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-foreground leading-tight">
                          {endpoint.redirectTo
                            ? w.redirectDomain
                            : endpoint.id === primaryId
                              ? w.primaryDomain
                              : interpolate(w.domainN, { n: String(index + 1) })}
                        </span>
                        <span className="block truncate text-sm text-muted-foreground">
                          {isOpen ? describeEndpointTarget(endpoint) : summary}
                        </span>
                      </span>
                    </button>
                    {renderProtection(endpoint)}
                    <button
                      type="button"
                      onClick={() => handleRemoveEndpoint(endpoint.id)}
                      disabled={endpoints.length <= 1}
                      className="inline-flex shrink-0 items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                    >
                      <UiIcon name="trash" className="size-3.5" />
                      {w.remove}
                    </button>
                  </div>
                  {isOpen && (
                    <div className="p-4 border-t border-border/40">
                      {renderRoutingCard(endpoint)}
                    </div>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              onClick={handleAddEndpoint}
              className="inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <UiIcon name="plus" className="size-4" />
              {w.addDomain}
            </button>
          </>
        ) : (
          renderRoutingCard(
            endpoints[0],
            <>
              {allowRemoveAll && removeButton(endpoints[0].id)}
              {addButton}
            </>,
          )
        )}
        {wwwControls}
      </div>
    );
  }

  return (
    <div className="bg-card rounded-xl border border-border/50 overflow-hidden">
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border/40">
        <div className="w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center">
          <UiIcon name="globe" className="size-3.5 text-primary" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground leading-tight">{w.domain}</h3>
          <p className="text-sm text-muted-foreground">
            {hasMultipleEndpoints
              ? interpolate(w.domainsRouted, { count: String(endpoints.length) })
              : w.accessibleWhere}
          </p>
        </div>
        <button
          type="button"
          onClick={handleAddEndpoint}
          className="inline-flex size-9 items-center justify-center rounded-xl bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          aria-label={w.addDomain}
          title={w.addDomain}
        >
          <UiIcon name="plus" className="size-4" />
        </button>
      </div>

      <div className="p-4 space-y-4">
        {hasMultipleEndpoints
          ? endpoints.map((endpoint, index) => {
              const isOpen = expandedIds.has(endpoint.id);
              const summary = endpointSummary(endpoint);
              return (
                <div
                  key={endpoint.id}
                  className="rounded-xl border border-border/50 bg-background/50 overflow-hidden"
                >
                  <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <button
                      type="button"
                      onClick={() => toggleExpanded(endpoint.id)}
                      aria-expanded={isOpen}
                      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-start focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <UiIcon
                        name="chevron-down"
                        className={`size-4 shrink-0 text-muted-foreground transition-transform ${isOpen ? "" : "-rotate-90"}`}
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-foreground leading-tight">
                          {endpoint.redirectTo
                            ? w.redirectDomain
                            : endpoint.id === primaryId
                              ? w.primaryDomain
                              : interpolate(w.domainN, { n: String(index + 1) })}
                        </span>
                        <span className="block truncate text-sm text-muted-foreground">
                          {isOpen ? describeEndpointTarget(endpoint) : summary}
                        </span>
                      </span>
                    </button>
                    {renderProtection(endpoint)}
                    <button
                      type="button"
                      onClick={() => handleRemoveEndpoint(endpoint.id)}
                      disabled={endpoints.length <= 1}
                      className="inline-flex shrink-0 items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                    >
                      <UiIcon name="trash" className="size-3.5" />
                      {w.remove}
                    </button>
                  </div>

                  {isOpen && (
                    <div className="p-4 border-t border-border/40">
                      {renderRoutingCard(endpoint)}
                    </div>
                  )}
                </div>
              );
            })
          : renderRoutingCard(
              endpoints[0],
              allowRemoveAll ? removeButton(endpoints[0].id) : undefined,
            )}

        {wwwControls}
      </div>
    </div>
  );
};

export default PublicEndpointsCard;
