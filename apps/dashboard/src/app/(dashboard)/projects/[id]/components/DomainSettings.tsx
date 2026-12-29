"use client";

import type { DomainDnsRecord, DomainVerifyResult } from "@/lib/api/domains";

import { Switch } from "@/components/ui/Switch";
import { RouteProtectionButton } from "@/components/routing/RouteProtectionButton";
import { DomainIngressMenu, IngressDestinationNotice } from "@/components/ingress/DomainIngressSettings";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { ActionButton, AddDomainCard, ProjectDomainRoutes, SectionCard } from "./ProjectDomainRoutes";
import { useHostingDomains } from "./useHostingDomains";
import { DomainVerificationProgress, HostingCertificateFields, HostingDomainDnsControls } from "./HostingDomainControls";
import { SkeletonList } from "@/components/ui/Skeleton";
import { AwsComposeRoutes, type RoutingEditor } from "./AwsComposeRoutes";
import { DOMAIN_VERIFY_CONCURRENCY, awsComposeRoutes, isCloudFrontRelease, getPortCheckIssue, projectDomainCapabilities } from "@repo/core";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { DomainResponseRoutes } from "@/components/routing/DomainResponseRoutes";
import { RoutingUnsyncedCallout } from "./RoutingUnsyncedCallout";
import { localizeDiagnosisMessage } from "@/lib/i18n/localize-issues";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { getApiErrorMessage, projectsApi, deployApi, domainsApi, servicesApi, type Service, type ServiceInput } from "@/lib/api";
import { useToast } from "@/context/ToastContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import type { Domain, DomainDiagnostics } from "@repo/contracts";
import { usePlatform } from "@/context/PlatformContext";
import { useCloud } from "@/context/CloudContext";
import { useCloudResourceKey } from "@/context/CloudResourceContext";
import PublicEndpointsCard from "@/components/routing/PublicEndpointsCard";
import DnsRecordCard from "@/components/domains/DnsRecordCard";
import { copyText } from "@/lib/clipboard";
import DnsChallengePanel from "@/components/domains/DnsChallengePanel";
import { AutoDnsPanel } from "@/components/shared/AutoDnsPanel";
import {
  PrepareStreamContent,
  useEdgeModal,
  useVerifyModal,
  useRoutingRetryModal,
  type SystemPrepareOptions,
} from "@/hooks/useSystemPrepareModal";
import { useLocalhostForward } from "@/hooks/useLocalhostForward";
import { HostedDomainPicker } from "@/components/domains/HostedDomainPicker";
import { hostingRouteIssue } from "@/lib/deployment-dns";
import { routingProgress } from "@/lib/aws/compose-editor";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { ServiceIcon } from "@/components/services/ServiceIcon";
import {
  createPublicEndpoint,
  ensurePublicEndpoints,
  type PublicEndpoint,
  type PortCheckUI,
  type OutputCheckUI,
} from "@/context/deployment/types";
import {
  resolvePublicEndpointHostname,
  validatedPublicEndpointPayload,
} from "@/lib/public-endpoint-payload";
import { buildOptimisticDomainRow, findLoadedDomainRow } from "./optimistic-domain-row";
import { configuredServiceEndpoints, defaultServiceRoutePort, serviceEndpointsPatch, servicePortTargets, type ServiceEndpoint } from "@/lib/service-endpoints";
import { getWwwDomainRouting } from "@/lib/www-domain-routing";

type RoutingEndpoint = Parameters<typeof resolvePublicEndpointHostname>[0];

type DomainTone = "success" | "warning" | "danger" | "neutral";
type PortHint = Pick<PortCheckUI, "port" | "serviceName" | "loopbackOnly">;

/**
 * Which static-404 a routed path is hitting. Three distinct diagnoses with three
 * distinct fixes, so they cannot share one message:
 *   missing    — nothing at the served path (wrong Output Directory, empty build)
 *   noIndex    — the directory is there but holds no index file
 *   notServed  — the edge answered 404/5xx for a real request to this route
 */
type OutputHint = {
  path: string;
  kind: "missing" | "noIndex" | "notServed";
  status?: number;
};

interface DomainSummaryItem {
  /** Unique key for React iteration — endpoint id OR hostname when no endpoint. */
  id: string;
  /**
   * Backing domain row id (`dom_...`). Required for POST /domains/:id/verify.
   * Undefined when the endpoint exists in publicEndpoints draft but the
   * corresponding domain row hasn't been persisted yet (pre-save state).
   */
  domainId?: string;
  title: string;
  hostname: string;
  typeLabel: string;
  mappedLabel: string;
  /** Numeric routed port + owning service id — used to match a live
   *  port-reachability check to this card. */
  mappedPort?: number;
  serviceId?: string;
  /** Routed path (static apps) — used to match a live static-output check. */
  targetPath?: string;
  liveUrl: string;
  isPrimary: boolean;
  /** True when the row exists in DB but verified=false / status=pending. */
  needsVerify: boolean;
  /**
   * TLS terminates at the operator's OWN proxy/CDN (a "bring your own" domain), so
   * certbot on this box neither issued nor can renew it — `manageDomainSsl` answers
   * `not_local` for renew/provision on such a row. Carried here so the menu can
   * hide an action that would silently do nothing. Uploading a cert (Origin CA) is
   * still valid and stays offered.
   */
  externalIngress?: boolean;
  operatorManagedOrigin?: boolean;
  manualSsl?: boolean;
  /** Canonical redirect: this hostname answers a 30x to `redirectTo` instead of
   *  serving. Shown on the card so a domain that deliberately serves nothing
   *  doesn't read as broken. */
  redirectTo?: string;
  redirectStatus?: number;
  status: { label: string; tone: DomainTone };
  ssl: { label: string; tone: DomainTone };
  /**
   * Why this domain isn't working, verbatim from the server.
   *
   * `summarizeCertbotFailure` already maps a failed issuance to the REAL cause
   * (DNS not resolving, :80 firewalled, a proxy answering 404) and
   * `recordVerifyFailure` persists it on the row. It was already in the API
   * payload and simply thrown away here, so a red "Error" pill was a dead end —
   * the operator could see that something broke but never what. Present = the
   * pills become pressable and open the diagnosis.
   */
  diagnosis?: DomainDiagnosis;
}

// Every card uses the persisted hostname's ownership and redirect settings.
// An endpoint without a saved domain can only describe a redirect.
function domainRouteSettings(
  domain?: Pick<Domain, "externalIngress" | "operatorManagedOrigin" | "manualSsl" | "redirectTo" | "redirectStatus"> | null,
  endpoint?: Pick<ServiceEndpoint, "redirectTo" | "redirectStatus">,
) {
  const route = domain ?? endpoint;
  return {
    externalIngress: domain?.externalIngress === true,
    operatorManagedOrigin: domain?.operatorManagedOrigin === true,
    manualSsl: domain?.manualSsl === true,
    redirectTo: route?.redirectTo || undefined,
    redirectStatus: route?.redirectStatus ?? undefined,
  };
}

interface DomainDiagnosis extends Omit<DomainDiagnostics, "reason" | "retryAction"> {
  reason: DomainDiagnostics["reason"] | "route_missing" | "managed_owner";
  retryAction: DomainDiagnostics["retryAction"] | "retry_routing";
  message: string | null;
  attempts: number;
  lastCheckedAt: string | null;
}

function toEditablePublicEndpoint(endpoint: any): PublicEndpoint {
  return createPublicEndpoint({
    id: typeof endpoint?.id === "string" ? endpoint.id : undefined,
    port:
      endpoint?.port !== undefined && endpoint?.port !== null
        ? String(endpoint.port)
        : "",
    targetPath: endpoint?.targetPath || "",
    domain: endpoint?.domain || "",
    customDomain: endpoint?.customDomain || "",
    domainType: endpoint?.domainType === "custom" ? "custom" : "free",
    // Must round-trip: the endpoints list is authoritative on save, so dropping a
    // redirect here would silently clear it on the next unrelated edit.
    redirectTo: typeof endpoint?.redirectTo === "string" ? endpoint.redirectTo : undefined,
    redirectStatus:
      typeof endpoint?.redirectStatus === "number" ? endpoint.redirectStatus : undefined,
  });
}

/**
 * Editable drafts for the project's public endpoints.
 *
 * A LOADED-BUT-EMPTY `publicEndpoints` means "this project has no routes", and
 * must stay empty. Seeding a `<slug>.<baseDomain>` placeholder there invented a
 * domain that doesn't exist, which is how deleting the last route appeared to
 * "auto-generate" one: the phantom rendered as a real card (Pending / Included
 * by host, with no DB row behind it so it couldn't be removed), and — because it
 * carried `domainType: "free"` — it also tripped the free-subdomain cloud gate on
 * the next save, refusing to add ANY domain with "Connect Openship Cloud…".
 *
 * The seed only applies when endpoints haven't loaded yet (undefined), and only
 * when a free managed subdomain is actually available (`freeAvailable`): on a
 * self-hosted instance with no cloud connection, `*.opsh.io` can't route at all,
 * so offering it as a default is never right.
 */
function createProjectEndpointDrafts(
  projectData: Record<string, any>,
  hasServer: boolean,
  runtimePort: string,
  freeAvailable: boolean,
): PublicEndpoint[] {
  if (Array.isArray(projectData.publicEndpoints)) {
    return projectData.publicEndpoints.map((endpoint) => toEditablePublicEndpoint(endpoint));
  }
  if (!freeAvailable) return [];
  return ensurePublicEndpoints(
    undefined,
    hasServer
      ? {
          port: runtimePort,
          domain: projectData.slug || projectData.name || "project",
          domainType: "free",
        }
      : {
          targetPath: "/",
          domain: projectData.slug || projectData.name || "project",
          domainType: "free",
        },
  );
}

/** Shared with the deploy wizard's Domains step — see lib/public-endpoint-payload. */
const buildPublicEndpointPayload = validatedPublicEndpointPayload;

/** Shared with the routing card so both resolve a hostname the same way. */
const resolveProjectEndpointHostname = resolvePublicEndpointHostname;

function describeDomainStatus(
  domain: any,
  project: any,
  t: Dictionary,
  serviceEnabled = true,
): Pick<DomainSummaryItem, "status" | "diagnosis"> {
  const s = t.projectSettings.domains.status;
  const diagnosis = resolveDomainDiagnosis(domain, project);
  if (!serviceEnabled)
    return {
      status: { label: t.projectDetail.services.detail.networking.paused, tone: "neutral" },
      diagnosis: {
        message: null,
        attempts: 0,
        lastCheckedAt: null,
        state: "waiting",
        reason: "disabled",
        retryAction: null,
        nextRetryAt: null,
        automaticRetry: "not_applicable",
      },
    };
  let status: DomainSummaryItem["status"];
  if (domain?.status === "removing") status = { label: s.removing, tone: "neutral" };
  else if (domain?.status === "dns_unconfirmed" && diagnosis?.reason === "verification" && diagnosis.state !== "failed")
    status = { label: s.dnsUnconfirmed, tone: "warning" };
  else if (!domain?.verified && diagnosis?.state === "failed")
    status = { label: s.failed, tone: "danger" };
  else if (!domain?.verified && diagnosis?.state === "waiting")
    status = { label: s.waiting, tone: "neutral" };
  else if (domain?.verified) status = { label: s.verified, tone: "success" };
  else if (diagnosis?.state === "pending") status = { label: s.pending, tone: "warning" };
  else if (domain?.status === "active") status = { label: s.active, tone: "success" };
  else status = { label: s.pending, tone: "warning" };
  return { status, diagnosis };
}

/**
 * Is there something to explain about this domain, and what?
 *
 * Only returned for a row that is actually in a bad/incomplete state — a healthy
 * domain's pills stay plain text so a pressable pill always means "there's a
 * reason in here". `message` may be null when the row is merely awaiting its
 * first check (nothing has failed yet); the details then explain the next step
 * instead of a failure.
 */
function resolveDomainDiagnosis(domain: any, project: any): DomainDiagnosis | undefined {
  const metadata = {
    message: typeof domain?.lastVerifyError === "string" ? domain.lastVerifyError : null,
    attempts: domain?.status !== "dns_unconfirmed" && typeof domain?.verifyAttempts === "number" ? domain.verifyAttempts : 0,
    lastCheckedAt: typeof domain?.lastCheckedAt === "string" ? domain.lastCheckedAt : null,
  };
  if (domain?.managedByOwner) {
    const expired = domain.sslExpiresAt && new Date(domain.sslExpiresAt).getTime() <= Date.now();
    if (domain.verified && !expired && ["active", "external"].includes(domain.sslStatus)) return undefined;
    return {
      ...metadata,
      state: expired || ["error", "expired"].includes(domain.sslStatus) || domain.status === "failed" ? "failed" : "waiting",
      reason: "managed_owner",
      retryAction: null,
      nextRetryAt: null,
      automaticRetry: "not_applicable",
    };
  }
  if (!domain) {
    const waiting = !project.activeDeploymentId || project.awaitingDecision;
    return {
      ...metadata,
      state: waiting ? "waiting" : "failed",
      reason: waiting ? "deployment" : "route_missing",
      retryAction: waiting ? null : "retry_routing",
      nextRetryAt: null,
      automaticRetry: "not_applicable",
    };
  }
  if (domain.diagnostics !== undefined)
    return domain.diagnostics ? { ...domain.diagnostics, ...metadata } : undefined;
  // Older servers do not expose their scheduler. Retain manual recovery without
  // inventing a scheduled retry during a dashboard/server upgrade.
  const unhealthy =
    domain.verified === false ||
    domain.status === "pending" ||
    domain.status === "failed" ||
    domain.sslStatus === "error" ||
    domain.sslStatus === "expired" ||
    domain.sslStatus === "provisioning" ||
    (domain.verified && domain.sslStatus === "none");
  if (!unhealthy) return undefined;
  return {
    ...metadata,
    state:
      (domain.status !== "dns_unconfirmed" && metadata.message) ||
      metadata.attempts > 0 ||
      domain.status === "failed" ||
      domain.sslStatus === "error" ||
      domain.sslStatus === "expired"
        ? "failed"
        : "waiting",
    reason: domain.verified ? "certificate" : "verification",
    retryAction: domain.manualSsl ? "verify_ssl" : "verify",
    nextRetryAt: null,
    automaticRetry: "unavailable",
  };
}

function resolveDomainSsl(hostname: string, domain: any, baseDomain: string, t: Dictionary): { label: string; tone: DomainTone } {
  const s = t.projectSettings.domains.ssl;
  if (domain?.managedByOwner && domain.sslStatus == null)
    return { label: s.unknown, tone: "neutral" };
  if (hostname.endsWith(`.${baseDomain}`)) {
    return { label: s.includedByHost, tone: "success" };
  }

  if (domain?.sslExpiresAt && new Date(domain.sslExpiresAt).getTime() <= Date.now()) {
    return { label: s.expired, tone: "danger" };
  }
  switch (domain?.sslStatus) {
    case "active":
      // Operator-supplied cert (BYO / Origin CA) — flag it so the user knows
      // it won't auto-renew via certbot.
      return { label: domain?.manualSsl ? s.manual : s.active, tone: "success" };
    case "external":
      return { label: s.external, tone: "success" };
    case "provisioning":
      return { label: s.provisioning, tone: "warning" };
    case "expired":
      return { label: s.expired, tone: "danger" };
    case "error":
      return { label: s.error, tone: "danger" };
    default:
      return { label: s.inactive, tone: "neutral" };
  }
}

interface DomainSettingsProps {
  /** Primary app routes only, including before it has a backing service row. */
  applicationScope?: boolean;
  /** Keep domain management inside a service, with an optional port selected. */
  serviceScope?: { serviceId: string; port?: number; add?: boolean };
  onRoutesChanged?: () => void | Promise<void>;
}

function OriginRouteSwitch({ checked, onChange, disabled }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const copy = t.projectSettings.domains.add;
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl bg-muted/25 px-4 py-3">
      <div>
        <p className="text-[13px] font-medium text-foreground">{copy.operatorOrigin}</p>
        <p className="text-xs text-muted-foreground">{copy.operatorOriginHint}</p>
      </div>
      <Switch checked={checked} onChange={onChange} ariaLabel={copy.operatorOrigin} disabled={disabled} size="lg" />
    </div>
  );
}

export function DomainSettings(props: DomainSettingsProps = {}) {
  const { projectData, access } = useProjectSettings();
  const { t } = useI18n();
  const link = projectData.providerImport;
  if (link) {
    const d = t.projectSettings.domains;
    return <ProjectDomainRoutes>
      {link.domains.map((hostname, index) =>
        <DomainOverviewCard key={hostname} domain={{
          id: hostname,
          title: index === 0 ? d.primaryDomainTitle : interpolate(d.domainNTitle, { n: String(index + 1) }),
          hostname,
          isPrimary: index === 0,
          liveUrl: "https://" + hostname,
          typeLabel: t.migration.linked.linked,
          mappedLabel: link.name,
        }} />
      )}
    </ProjectDomainRoutes>;
  }
  const providerUrl = projectData.providerUrl ?? access?.url;
  const { hosting, customDomains, selfHostedEdge } = projectDomainCapabilities({ ...projectData, providerUrl });
  if (hosting !== "openship") {
    if (props.serviceScope || props.applicationScope) return null;
    const plan = projectData.awsRelease?.kind === "compose" && projectData.awsRelease.compose;
    if (plan && (!providerUrl || !projectData.activeDeploymentId)) {
      return <AwsComposeRoutes key={projectData.id} plan={plan} />;
    }
    return (
      <HostedProjectRoutes
        key={[projectData.id, projectData.activeDeploymentId, providerUrl].join(":")}
        id={projectData.id}
        url={providerUrl ?? null}
        primaryUrl={access?.url ?? providerUrl ?? null}
        customDomains={plan ? isCloudFrontRelease(providerUrl!) : customDomains}
        plan={plan || undefined}
        workerCredentialId={projectData.cloudflareRelease?.credentialId}
      />
    );
  }
  return <OpenShipDomainSettings {...props} selfHostedEdge={selfHostedEdge} />;
}

/** Bind live hosting data to the same project route list and editor used for server routes. */
function HostedProjectRoutes({
  id,
  url,
  primaryUrl,
  customDomains,
  plan,
  workerCredentialId,
}: {
  id: string;
  url: string | null;
  primaryUrl: string | null;
  customDomains: boolean;
  plan?: import("@repo/core").AwsComposeOptions;
  workerCredentialId?: string;
}) {
  const { t } = useI18n();
  const d = t.projectSettings.domains;
  const copy = t.projectSettings.hostingDomains;
  const editable = Boolean(url && customDomains);
  const model = useHostingDomains(id, editable);
  const routingEditor = useRef<RoutingEditor>(null);
  const [removal, setRemoval] = useState<{ hostname: string; revision: string }>();
  const hostingLabel = workerCredentialId ? "Cloudflare Workers" : "Amazon CloudFront";
  const { site } = model;
  const provider = site?.domain ?? (url ? new URL(url).hostname : undefined);
  const savedPrimary = primaryUrl ? new URL(primaryUrl).hostname : undefined;
  const primaryHost = site?.primaryHostname ?? (
    !site || (!workerCredentialId && savedPrimary && site.aliases.includes(savedPrimary)) ? savedPrimary : provider
  );
  const liveUrl = primaryHost ? "https://" + primaryHost : url;
  const loaded = !!site;
  useEffect(() => {
    if (loaded && liveUrl !== primaryUrl) invalidateProjectCaches(id);
  }, [id, loaded, liveUrl, primaryUrl]);
  const verification = site?.verification;
  const verifyingHosts = verification?.hostnames ?? [];
  const aliases = [...new Set([...(site?.aliases ?? []), ...verifyingHosts])].filter(host => host !== provider);
  const addresses = [...new Set([primaryHost, ...aliases, provider])].filter(
    (host): host is string => !!host && (host !== provider || !site?.defaultAddressDisabled || verifyingHosts.includes(host)),
  );
  const { pendingDomainAction, setPendingDomainAction, projectData } = useProjectSettings();
  const routing = routingProgress(projectData.lifecycleOperation) === "running";
  const wasRouting = useRef(routing);
  useEffect(() => {
    if (wasRouting.current && !routing) model.refresh();
    wasRouting.current = routing;
  }, [routing, model.refresh]);
  const setupBusy = !!site?.pending || routing || (!!verification && verification.phase !== "failed");
  const existing = aliases.map(hostname => ({ id: hostname, hostname }));
  const problem = hostingRouteIssue(model.route, existing);
  const busy = model.saving || setupBusy;
  useEffect(() => {
    if (pendingDomainAction !== "add") return;
    if (editable && !site) return;
    if (editable && !model.open) model.toggleSetup();
    setPendingDomainAction(null);
  }, [pendingDomainAction, editable, site, model.open, model.toggleSetup, setPendingDomainAction]);

  const routes = projectData.activeAwsRoutes ?? awsComposeRoutes(plan);
  const dedicated = (host: string) => routes.find(route => route.hostnames?.includes(host));
  const shared = routes.find(route => !route.hostnames && route.path === "/");
  const replacement = verification?.replacementHostname;
  const removingDefault = !!removal && removal.hostname === provider;
  const moveFrom = removal && dedicated(removal.hostname);
  const needsPrimary = removingDefault && primaryHost === provider && !replacement;
  // Removing the only public address must offer a usable next step. Do not
  // drop traffic or silently choose between multiple replacement domains.
  function removalOptions(hostname: string) {
    if (needsPrimary) {
      const failed = verification?.phase === "failed" && verifyingHosts.find(host => host !== provider);
      if (failed) return {
        description: `Finish connecting ${failed} first. Retrying checks DNS and HTTPS while your default address stays live.`,
        confirmLabel: t.projects.routingRetry.retry,
        action: () => model.retryVerification(failed),
      };
      const candidates = aliases.filter(host => !dedicated(host) && !host.startsWith("*."));
      if (candidates.length === 1 && !busy) {
        const candidate = candidates[0]!;
        return {
          description: `Make ${candidate} primary first. Then you can remove the default address.`,
          confirmLabel: d.menu.setPrimary,
          action: async () => {
            if (await model.makePrimary(candidate)) invalidateProjectCaches(id);
          },
        };
      }
      if (!candidates.length && !busy) return {
        description: "Connect a custom domain before removing the default address. Your current address will stay live during setup.",
        confirmLabel: d.actions.addDomain,
        action: () => { if (!model.open) model.toggleSetup(); },
      };
      return {
        description: "Choose a custom domain and set it as primary before removing the default address.",
        disabled: true,
      };
    }
    if (removingDefault) return replacement ? {
      description: `The default address stays live until HTTPS and DNS are ready for ${replacement}. Then direct requests to ${provider} will be blocked.`,
      confirmLabel: "Remove after verification",
    } : {
      description: `Direct requests to ${provider} will stop. ${primaryHost} stays live. Keep the CloudFront address as your DNS target.`,
    };
    if (moveFrom) return {
      description: `Remove this hostname from the ${moveFrom.name} service route first.`,
      confirmLabel: d.menu.editRoute,
      action: () => routingEditor.current?.editRoute(moveFrom.name),
    };
    if (hostname === primaryHost && site?.defaultAddressDisabled) return {
      description: "Choose another primary domain or restore the default address before removing this domain.",
      confirmLabel: "Restore default address",
      action: model.restore,
    };
    return {
      description: workerCredentialId ? undefined :
        "This will stop routing this domain to your project. OpenShip removes only DNS records it created and still manages.",
    };
  }
  const options = removal && removalOptions(removal.hostname);
  const providerActions: MenuAction[] = site ? [
    {
      id: "console",
      label: workerCredentialId ? hostingLabel : copy.distribution,
      icon: <UiIcon name="external-link" className="size-4" />,
      onClick: () => window.open(site.consoleUrl, "_blank", "noopener,noreferrer"),
    },
    { id: "refresh", label: copy.refresh, icon: <UiIcon name="refresh" className="size-4" />, onClick: model.refresh },
  ] : [];
  return (
    <div className="space-y-5">
      {plan && <AwsComposeRoutes ref={routingEditor} plan={plan} site={site} />}
      {model.error && (
        <div role="alert" className="flex items-center justify-between gap-3 text-sm text-danger">
          {model.error}
          <ActionButton label={copy.refresh} icon="refresh" onClick={model.refresh} />
        </div>
      )}
      <ProjectDomainRoutes
        title={d.toast.domainsTitle}
        tools={site?.defaultAddressDisabled && verification?.defaultAddressEnabled === undefined && (
          <ActionButton label="Restore default address" icon="refresh" onClick={model.restore} disabled={busy} />
        )}
        setup={
          <AddDomainCard
            hostname={model.hostname}
            hostnamePicker={
              <HostedDomainPicker
                compact
                replacementLabel="Approve replacement"
                route={model.route}
                routes={existing}
                workerCredentialId={workerCredentialId}
                projectId={id}
                disabled={busy}
                onChange={model.setRoute}
              />
            }
            onHostnameChange={hostname => model.setRoute({ id: "new", hostname })}
            onSubmit={model.attach}
            disabled={!site || busy || !!problem}
            busy={model.saving}
          >
            {!workerCredentialId && model.hostname && !problem && (
              <p className="text-sm text-muted-foreground">
                {model.route.dnsCredentialId
                  ? "OpenShip verifies HTTPS and updates DNS after CloudFront is ready."
                  : "OpenShip prepares HTTPS. Add the DNS records shown here to finish connecting your domain."}
                {liveUrl === url && model.route.dnsCredentialId && " This domain will become your primary URL."}
              </p>
            )}
            {!workerCredentialId && site?.certificateSetup && model.hostname && !model.route.dnsCredentialId && (
              <HostingCertificateFields
                setup={site.certificateSetup}
                value={model.certificate}
                onChange={model.setCertificate}
              />
            )}
            {model.formError && (
              <p role="alert" className="text-sm text-danger">
                {model.formError}
              </p>
            )}
          </AddDomainCard>
        }
        toggleSetup={editable ? model.toggleSetup : undefined}
        setupOpen={model.open}
        addDisabled={model.saving || (!model.open && (!site || setupBusy))}
      >
        {!url && (
          <SectionCard title={t.projectDetail.general.productionUrl.title} icon="globe">
            <InfoRow label={d.overview.status} value={t.projects.sidebar.noDomain} />
          </SectionCard>
        )}
        {editable && !site && !model.error && <SkeletonList label={copy.title} count={1} />}
        {addresses.map((hostname, index) => {
          const isDefault = hostname === provider;
          const primary = hostname === primaryHost;
          const ownRoute = dedicated(hostname);
          const route = ownRoute ?? shared;
          const check = verifyingHosts.includes(hostname) ? verification : undefined;
          const validation = check?.validationRecords?.find(record => record.hostname === hostname);
          const changing = !!check || (!isDefault && !primary && !!site?.pending);
          const ready = !changing || (isDefault && !site?.defaultAddressDisabled);
          const removing = isDefault && verification?.removeDefaultAfter;
          const failed = check?.phase === "failed";
          const status = failed ? d.status.failed
            : removing ? "Removing after verification"
            : check?.defaultAddressEnabled !== undefined ? (check.defaultAddressEnabled ? "Restoring address" : d.status.removing)
            : check ? copy.verification[check.phase] : changing ? copy.updating : d.status.active;
          return (
            <DomainOverviewCard
              key={hostname}
              domain={{
                id: hostname,
                title: primary ? d.primaryDomainTitle : interpolate(d.domainNTitle, { n: String(index + 1) }),
                isPrimary: primary,
                hostname,
                liveUrl: ready ? "https://" + hostname : "",
                status: { label: status, tone: failed ? "danger" : changing || removing ? "neutral" : "success" },
                typeLabel: isDefault ? hostingLabel : d.typeCustom,
                mappedLabel: route && [route.name, route.port && interpolate(d.portLabel, { port: String(route.port) })].filter(Boolean).join(" · "),
                ssl: isDefault ? { label: d.ssl.includedByHost, tone: "success" }
                  : resolveDomainSsl(hostname, {
                      sslStatus: ready || check?.phase === "dns" || (site?.aliases.includes(hostname) && !site.pending)
                        ? "active" : failed ? "error" : "provisioning",
                    }, "", t),
              }}
              actions={site ? {
                disabled: busy,
                onEdit: plan && projectData.activeDeploymentId ? () => routingEditor.current?.editRoute(route?.name) : undefined,
                onSetPrimary: !primary && !ownRoute && !check ? async () => {
                  if (await model.makePrimary(hostname)) invalidateProjectCaches(id);
                } : undefined,
                onRemove: isDefault && (workerCredentialId || removing || check) ? undefined :
                  () => setRemoval({ hostname, revision: site.revision }),
                removeDisabled: model.saving || routing || (isDefault ? setupBusy && !replacement
                  : !!site.pending || (setupBusy && !check)),
              } : undefined}
              activity={check ? retry => (
                <DomainVerificationProgress hostname={hostname} verification={check} retry={retry} />
              ) : undefined}
              onRetryRouting={failed ? () => void model.retryVerification(hostname) : undefined}
              retryBusy={model.saving}
              menuActions={isDefault ? providerActions : undefined}
              autoOpenRecords={!!validation || (!changing && !site?.pending && model.addedHost === hostname)}
              dnsControls={workerCredentialId || isDefault ? undefined :
                validation ? (
                  <DnsRecordCard
                    record={{ type: "CNAME", host: validation.name, value: validation.value }}
                    purpose={interpolate(copy.validationCname, { hostname })}
                  />
                ) : site && !changing && !hostname.startsWith("*.") ? (
                  <HostingDomainDnsControls id={id} hostname={hostname} onConfigured={model.refresh} />
                ) : undefined
              }
            />
          );
        })}
      </ProjectDomainRoutes>
      {removal && options && (
        <RemoveRouteModal
          hostname={removal.hostname}
          removing={model.saving}
          description={options.description}
          confirmLabel={options.confirmLabel}
          prerequisite={!!options.action}
          disabled={options.disabled || removal.revision !== site?.revision}
          onClose={() => setRemoval(undefined)}
          onConfirm={async () => {
            if (options.action) await options.action();
            else if (await model.detach(removal.hostname, removal.revision)) invalidateProjectCaches(id);
            setRemoval(undefined);
          }}
        />
      )}
    </div>
  );
}

const OpenShipDomainSettings = ({ applicationScope = false, serviceScope, onRoutesChanged, selfHostedEdge }: DomainSettingsProps & { selfHostedEdge: boolean }) => {
  const {
    domainsData,
    updateDomains,
    id,
    projectData,
    setProjectData,
    buildData,
    servicesData,
    refreshServices,
    pendingDomainAction,
    setPendingDomainAction,
    access,
  } = useProjectSettings();
  const { showToast } = useToast();
  const { t } = useI18n();
  const router = useRouter();
  const { baseDomain, selfHosted } = usePlatform();
  // `selfHosted` is INSTANCE-level (this install runs self-hosted). A cloud-OWNED
  // project (deployTarget "cloud") is canonical on Openship Cloud and uses the
  // Oblien edge — the self-hosted edge features (edge-status, route-rules) aren't
  // proxied for it, so their local endpoints 404. Gate those on the PROJECT being
  // non-cloud, not on the instance flag.
  const isCloudProject = projectData.deployTarget === "cloud";
  // Free .<baseDomain> subdomains route through the Openship Cloud edge, so
  // choosing "free" without a cloud connection opens the connect-cloud modal
  // (requireCloud returns true immediately on SaaS / when already connected).
  const { requireCloud, connected: cloudConnected } = useCloud();
  // Awaitable: resolves true when connected (or after the user connects via the
  // modal), false on dismiss. Callers `await` it so a free route is only chosen/
  // saved once cloud is available. Single source: the `managed-project-domain`
  // capability (copy from the shared registry).
  const freeNeedsCloud = () => requireCloud("managed-project-domain", { domain: baseDomain });
  const resourceKey = useCloudResourceKey();
  const routingLogStorageKey = `openship:routing-log:dismissed:${resourceKey}:${id}`;
  const seenRoutingSession = useRef<string | null>(null);
  const routingSessionId = useRef<string | null>(null);
  const rememberRoutingSession = useCallback((sessionId: string) => {
    routingSessionId.current = sessionId;
  }, []);
  const [routingOperation, setRoutingOperation] = useState<{
    id: number;
    opts: SystemPrepareOptions;
    running: boolean;
  } | null>(null);
  const routingOperationRef = useRef<{ id: number; running: boolean } | null>(null);
  const routingSequence = useRef(0);
  const routingLogRef = useRef<HTMLElement>(null);
  const presentRoutingRetry = useCallback((opts: SystemPrepareOptions) => {
    // Every domain's Retry opens the same project operation. Repeated clicks
    // keep its live stream and logs instead of queuing another repair.
    if (!routingOperationRef.current?.running) {
      const operation = { id: ++routingSequence.current, running: true };
      let activeStreams = 0;
      routingOperationRef.current = operation;
      setRoutingOperation({
        id: operation.id,
        running: true,
        opts: {
          ...opts,
          onStart: () => {
            activeStreams++;
            operation.running = true;
            setRoutingOperation((current) =>
              current?.id === operation.id ? { ...current, running: true } : current,
            );
            opts.onStart?.();
          },
          onSettled: () => {
            // StrictMode may finish an aborted stream after starting its
            // replacement. Only the last settlement makes this operation idle.
            operation.running = --activeStreams > 0;
            setRoutingOperation((current) =>
              current?.id === operation.id ? { ...current, running: operation.running } : current,
            );
            opts.onSettled?.();
          },
        },
      });
    }
    routingLogRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    return "project-routing-retry";
  }, []);
  const closeRoutingLog = useCallback(() => {
    if (routingSessionId.current) {
      try { sessionStorage.setItem(routingLogStorageKey, routingSessionId.current); } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings"); /* optional preference */ }
    }
    routingOperationRef.current = null;
    setRoutingOperation(null);
  }, [routingLogStorageKey]);
  useEffect(() => {
    seenRoutingSession.current = null;
    routingSessionId.current = null;
    routingOperationRef.current = null;
    setRoutingOperation(null);
  }, [id, resourceKey]);
  useEffect(() => {
    if (routingOperation)
      routingLogRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }, [routingOperation]);
  const openRoutingRetry = useRoutingRetryModal(presentRoutingRetry);
  // Self-hosted checks have independent streams. Only a project-wide routing
  // operation owns the shared routing log above.
  const [verificationLogs, setVerificationLogs] = useState(new Map<string, {
    key: number; opts: SystemPrepareOptions; running: boolean;
  }>());
  const openVerifyModal = useVerifyModal(useCallback((opts: SystemPrepareOptions) => {
    const key = ++routingSequence.current;
    const url = opts.streamUrl;
    let streams = 0;
    const running = (value: boolean) => setVerificationLogs((logs) => {
      const current = logs.get(url);
      if (current?.key !== key || current.running === value) return logs;
      return new Map(logs).set(url, { ...current, running: value });
    });
    const stream = {
      ...opts,
      onStart: () => {
        if (++streams === 1) { running(true); opts.onStart?.(); }
      },
      onSettled: () => {
        // StrictMode can start a replacement before the first stream settles.
        if (--streams === 0) { running(false); opts.onSettled?.(); }
      },
    };
    setVerificationLogs((logs) => new Map(logs).set(url, { key, opts: stream, running: true }));
    return url;
  }, []));
  const openEdgeModal = useEdgeModal(presentRoutingRetry);
  const automaticChecksPending = domainsData.domains.some(
    (domain) => domain.diagnostics?.nextRetryAt,
  );
  useEffect(() => {
    if (!automaticChecksPending) return;
    let cancelled = false;
    let reading = false;
    const refresh = async () => {
      if (reading || document.visibilityState === "hidden") return;
      reading = true;
      try {
        const result = await domainsApi.list(String(id));
        if (!cancelled)
          updateDomains(
            result.data.map((domain) => ({
              ...domain,
              domain: domain.hostname,
              primary: domain.isPrimary,
            })),
          );
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
        // A failed status read preserves the last known state; it is not a
        // failed verification and must not change the domain's status.
      } finally {
        reading = false;
      }
    };
    const timer = setInterval(() => void refresh(), 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [id, automaticChecksPending, updateDomains]);

  const [newDomain, setNewDomain] = useState("");
  const [dnsSetup, setDnsSetup] = useState<{ domainId: string; hostname: string; renew?: boolean } | null>(null);
  useEffect(() => setDnsSetup(null), [id, serviceScope?.serviceId]);
  const dnsSetupAnchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (dnsSetup) dnsSetupAnchor.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [dnsSetup]);
  const usesDnsSetup = (hostname: string) => {
    const row = domainsData.domains.find((item: any) => (item.hostname ?? item.domain) === hostname);
    return selfHosted && !isCloudProject && !row?.externalIngress && !row?.manualSsl &&
      (hostname.startsWith("*.") || row?.sslChallenge === "dns-01");
  };
  // Unified "add domain" = add a route: pick free/custom + the port it maps to.
  // Same model services use; single-app just gets a lighter form.
  const [newDomainType, setNewDomainType] = useState<"free" | "custom">("custom");
  const [newDomainPort, setNewDomainPort] = useState("");
  // Static apps route a custom domain to a deployment PATH (not a port). Default
  // "/", user-editable so one project can serve different paths per domain.
  const [newDomainPath, setNewDomainPath] = useState("/");
  const [showCustomDomainSection, setShowCustomDomainSection] = useState(false);
  const [includeWww, setIncludeWww] = useState(false);
  const [sslChallenge, setSslChallenge] = useState<"http-01" | "dns-01">("http-01");
  // TLS + ingress handled upstream (Cloudflare Tunnel / LB): verify via TXT
  // only, skip certbot, serve plain HTTP. The domain need not resolve to us.
  const [externalIngress, setExternalIngress] = useState(false);
  const [operatorOrigin, setOperatorOrigin] = useState(false);
  const [savingOrigin, setSavingOrigin] = useState(false);
  const supportsOperatorOrigin = selfHosted && selfHostedEdge && projectData.appTemplateId !== "openship";
  const useOperatorOrigin = supportsOperatorOrigin && externalIngress && operatorOrigin;
  const saveOrigin = async (hostname: string, checked: boolean) => {
    if (!id || savingOrigin) return;
    setSavingOrigin(true);
    try {
      await domainsApi.setOriginOwner(id, hostname, checked);
      invalidateProjectCaches(id);
      const copy = t.projectSettings.domains.add;
      showToast(checked ? interpolate(copy.operatorOriginSaved, { hostname }) : copy.openshipOriginSaved, "success");
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.domains.toast.routingUpdateFailed), "error");
    } finally {
      setSavingOrigin(false);
    }
  };
  const wildcardDomain = newDomain.trim().toLowerCase().startsWith("*.");
  const effectiveSslChallenge = wildcardDomain ? "dns-01" : sslChallenge;
  const effectiveIncludeWww = !wildcardDomain && !useOperatorOrigin && includeWww;
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Hostname of the row currently running its Renew action. Null when no
  // renew is in flight. Per-row so multi-domain projects can renew one
  // cert without blanking the button on every other row.
  const [renewingHostname, setRenewingHostname] = useState<string | null>(null);
  // Domain id currently running its read-only "Recheck SSL" action.
  // Domain targeted by the "Upload certificate" modal (BYO / Origin CA), plus
  // the PEM inputs and in-flight flag. Null when the modal is closed.
  const [certUploadDomain, setCertUploadDomain] = useState<{ domainId: string; hostname: string } | null>(null);
  const [certPem, setCertPem] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [isUploadingCert, setIsUploadingCert] = useState(false);
  const [dnsRecords, setDnsRecords] = useState<DomainDnsRecord[]>([]);
  const [previewedRecords, setPreviewedRecords] = useState<DomainDnsRecord[]>([]);
  // The domain row that the DNS Records panel below is currently showing
  // records for. Populated on successful connectDomain so the panel's
  // bottom CTA can re-run verify against the exact row the user just
  // created (instead of guessing by hostname).
  // A LIST, not one row: "Include www" claims a SECOND hostname, and that sibling
  // verifies + certs entirely on its own. Tracking only the apex meant the panel
  // offered Verify for one of the two domains it had just created, and the other
  // sat pending with no affordance at all.
  const [pendingVerifyDomains, setPendingVerifyDomains] = useState<
    Array<{ id: string; hostname: string }>
  >([]);
  const [editingRouteTarget, setEditingRouteTarget] = useState<DomainSummaryItem | null>(null);
  const editingRouteServiceId = editingRouteTarget?.serviceId ?? null;
  const [routeSavingServiceId, setRouteSavingServiceId] = useState<string | null>(null);
  // Local draft for the "Edit route" modal — the card edits this in memory; the
  // API is hit ONCE on Save (not on every toggle/keystroke).
  const [routeDraft, setRouteDraft] = useState<PublicEndpoint[] | null>(null);
  const originalRouteDraft = useRef<{ configured: PublicEndpoint[]; editable: PublicEndpoint[] }>({
    configured: [],
    editable: [],
  });
  // "Add route" form: bind a domain and container port to the selected service.
  const services = servicesData.services;
  const servicesLoading = servicesData.isLoading;
  const [showAddRoute, setShowAddRoute] = useState(serviceScope?.add ?? false);
  const [portFilter, setPortFilter] = useState(serviceScope?.port);
  const [chosenServiceId, setChosenServiceId] = useState<string | null>(null);
  const soleService = services.length === 1 && services[0].enabled ? services[0] : undefined;
  const addRouteServiceId = serviceScope?.serviceId ?? chosenServiceId ?? soleService?.id ?? "";
  const addRouteService = services.find(service => service.id === addRouteServiceId);
  const defaultRoutePort = portFilter ?? defaultServiceRoutePort(addRouteService);
  // A free *.<baseDomain> subdomain only routes through the Openship Cloud edge,
  // so it's a usable default only on a cloud-connected (or SaaS) instance.
  const freeDomainsAvailable = !selfHosted || cloudConnected;
  const initialRouteDraft = useMemo(() => [createPublicEndpoint({
    domainType: freeDomainsAvailable ? "free" : "custom",
    port: defaultRoutePort,
  })], [freeDomainsAvailable, defaultRoutePort]);
  const [editedRouteDraft, setEditedRouteDraft] = useState<PublicEndpoint[] | null>(null);
  const addRouteDraft = editedRouteDraft ?? initialRouteDraft;
  const [addRouteError, setAddRouteError] = useState<string | null>(null);
  const [addRouteSaving, setAddRouteSaving] = useState(false);
  const [isSavingPublicEndpoints, setIsSavingPublicEndpoints] = useState(false);
  // Route the user has asked to remove (drives the styled confirm modal instead
  // of an ugly native window.confirm).
  const [removeTarget, setRemoveTarget] = useState<DomainSummaryItem | null>(null);
  const [removing, setRemoving] = useState(false);
  const [isEditingDomains, setIsEditingDomains] = useState(false);
  // Reserve synchronously so two clicks in the same render cannot start two
  // checks. A late response from a previous project cannot settle a new check.
  type CheckKind = "domain" | "ssl";
  const activeChecks = useRef(new Map<string, CheckKind>());
  const [verifying, setVerifying] = useState<ReadonlyMap<string, CheckKind>>(new Map());
  const [verifyFailures, setVerifyFailures] = useState(new Map<string, DomainVerifyResult>());
  const atCheckLimit = verifying.size >= DOMAIN_VERIFY_CONCURRENCY;
  useEffect(() => {
    activeChecks.current = new Map();
    setVerifying(new Map());
    setVerifyFailures(new Map());
    setVerificationLogs(new Map());
    return () => { activeChecks.current = new Map(); };
  }, [id, resourceKey]);

  // Live port reachability of the active deployment (advisory) — drives the
  // per-card "nothing responded on port X" hint. [] = no signal → no hint.
  const [portChecks, setPortChecks] = useState<PortCheckUI[]>([]);
  // Static apps only: live "is there output at this path?" (advisory).
  const [outputChecks, setOutputChecks] = useState<OutputCheckUI[]>([]);
  const scopedService = serviceScope ? services.find((service) => service.id === serviceScope.serviceId) : null;
  const scopedEndpointCount = scopedService ? configuredServiceEndpoints(scopedService).length : null;
  useEffect(() => {
    if (serviceScope && scopedEndpointCount === 0) setShowAddRoute(true);
  }, [serviceScope?.serviceId, scopedEndpointCount]);
  const hasProjectServer = projectData.options?.hasServer ?? buildData.hasServer ?? true;

  const projectRuntimePort = String(
    projectData.options?.productionPort ||
    buildData.productionPort ||
    projectData.port ||
    "",
  );
  // "Single app" (project-level routing) keys on the SERVER's service count, not
  // the async services list: during the services fetch that list is briefly empty,
  // which would transiently classify a compose project as single-app and flash the
  // wrong (project-level / localhost) cards. serviceCount ships on the project
  // payload, so this is correct from first render.
  const projectHasServices =
    Number(projectData.serviceCount ?? 0) > 0 || services.length > 0;
  const hasProjectLevelRouting =
    !serviceScope && (applicationScope || (Array.isArray(projectData.publicEndpoints) && projectData.publicEndpoints.length > 0) ||
    !projectHasServices);
  const draftPublicEndpoints = useMemo(
    () =>
      createProjectEndpointDrafts(
        projectData,
        hasProjectServer,
        projectRuntimePort,
        freeDomainsAvailable,
      ),
    [projectData, hasProjectServer, projectRuntimePort, freeDomainsAvailable],
  );
  const [publicEndpoints, setPublicEndpoints] = useState<PublicEndpoint[]>(draftPublicEndpoints);
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null);

  const domainSummaries = useMemo<DomainSummaryItem[]>(() => {
    // SERVER TRUTH ONLY. A loaded-but-empty list means "no routes" and must render
    // as none — falling back to the local edit draft here is what displayed a
    // phantom `<slug>.<baseDomain>` card after the last route was deleted. The
    // draft is for the editor; this list describes what actually exists.
    const endpointSource = Array.isArray(projectData.publicEndpoints)
      ? projectData.publicEndpoints
      : publicEndpoints;
    const domains = Array.isArray(domainsData.domains) ? domainsData.domains : [];
    const domainById = new Map(
      domains
        .filter((domain) => typeof domain?.id === "string")
        .map((domain) => [domain.id, domain]),
    );
    const domainByHostname = new Map(
      domains
        .filter((domain) => typeof domain?.hostname === "string")
        .map((domain) => [domain.hostname.toLowerCase(), domain]),
    );

    return endpointSource
      .map((endpoint: any, index: number): DomainSummaryItem | null => {
        const hostname = resolveProjectEndpointHostname(endpoint, baseDomain);
        if (!hostname) return null;

        const domain =
          (typeof endpoint?.id === "string" ? domainById.get(endpoint.id) : undefined) ||
          domainByHostname.get(hostname) ||
          null;
        if (applicationScope && !serviceScope && domain?.serviceId) return null;
        const mappedPort = endpoint?.port !== undefined && endpoint?.port !== null
          ? String(endpoint.port)
          : projectRuntimePort;

        // domainId comes from the persisted domain row, NOT the endpoint
        // — the verify endpoint at POST /domains/:id/verify keys on the
        // dom_... row id. Without this, the Verify button has nothing to
        // call. needsVerify is true ONLY when the row exists in DB
        // (domain is non-null) AND verified is explicitly false.
        const domainId = typeof domain?.id === "string" ? domain.id : undefined;
        const needsVerify = !!domain && domain.verified === false;

        return {
          id: endpoint?.id || hostname,
          domainId,
          title: index === 0 ? t.projectSettings.domains.primaryDomainTitle : interpolate(t.projectSettings.domains.domainNTitle, { n: String(index + 1) }),
          hostname,
          typeLabel: endpoint?.domainType === "custom" ? t.projectSettings.domains.typeCustom : t.projectSettings.domains.typeFree,
          mappedLabel: hasProjectServer
            ? (mappedPort ? interpolate(t.projectSettings.domains.portLabel, { port: String(mappedPort) }) : t.projectSettings.domains.noPortSelected)
            : (endpoint?.targetPath || "/"),
          mappedPort: hasProjectServer ? (Number(mappedPort) || undefined) : undefined,
          targetPath: hasProjectServer ? undefined : (endpoint?.targetPath || "/"),
          liveUrl: `https://${hostname}`,
          isPrimary: index === 0,
          needsVerify,
          ...describeDomainStatus(domain, projectData, t),
          ssl: resolveDomainSsl(hostname, domain, baseDomain, t),
          ...domainRouteSettings(domain, endpoint),
        };
      })
      .filter((domain): domain is DomainSummaryItem => domain !== null);
  }, [
    applicationScope,
    serviceScope?.serviceId,
    projectData.publicEndpoints,
    projectData.activeDeploymentId,
    projectData.awaitingDecision,
    publicEndpoints,
    domainsData.domains,
    baseDomain,
    hasProjectServer,
    projectRuntimePort,
    t,
  ]);

  const primaryProjectDomain = domainSummaries[0] ?? null;

  const primaryDomainName = primaryProjectDomain?.hostname || "";
  const hasDomain = !!primaryDomainName;

  // An edge (OpenResty owning the server's 80/443) is needed by ANY deployed
  // self-hosted stack that serves a public route — a compose stack with an
  // exposed service OR a single/project-level app that has a domain. This used
  // to require an exposed SERVICE, so the single-project Domains tab never
  // surfaced the edge status / "Set up edge" control (the edge was only wired
  // implicitly on first-route publish). Probe once so the shared control can
  // show "Edge ready" vs "Set up edge" without the user having to click.
  const edgeDeployment = selfHosted && !isCloudProject && projectData.id === id &&
    (services.some((s) => s.enabled && s.exposed) || (hasProjectLevelRouting && hasDomain))
    ? projectData.activeDeploymentId
    : null;
  const loadEdge = useCallback(
    async () => edgeDeployment ? projectsApi.getEdgeStatus(id) : null,
    [id, edgeDeployment],
  );
  const { data: edge, loading: checkingEdge, refreshing, error: edgeError, refresh: checkEdge } = useScopedResource(loadEdge);

  useEffect(() => {
    const sessionId = projectData.routingRetry?.sessionId;
    if (projectData.id !== id || !sessionId || seenRoutingSession.current === sessionId) return;
    seenRoutingSession.current = sessionId;
    if (routingOperationRef.current) return;
    try { if (sessionStorage.getItem(routingLogStorageKey) === sessionId) return; } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings"); /* optional preference */ }
    // Reopening the page reads the retained session, even if it finished while
    // the page was loading. GET can never start another route/certificate write.
    openRoutingRetry(String(id), { attachSessionId: sessionId, onSession: rememberRoutingSession, onDone: checkEdge });
  }, [id, resourceKey, projectData.id, projectData.routingRetry?.sessionId, routingLogStorageKey, openRoutingRetry, rememberRoutingSession, checkEdge]);

  const retryRouting = () =>
    openRoutingRetry(String(id), {
      onSession: rememberRoutingSession,
      onDone: checkEdge,
    });

  // Install/own OpenResty + apply routes reload-free (no redeploy), surfacing the
  // 80/443 takeover consent if a foreign proxy holds them. Reused by the first
  // route publish + the "Set up edge" action. Re-checks edge health on completion
  // so the button flips to "Edge ready".
  const openEdge = useCallback(
    () =>
      openEdgeModal(id, {
        onSettled: () => {
          invalidateProjectCaches(id);
          router.refresh();
          checkEdge();
        },
      }),
    [openEdgeModal, id, router, checkEdge],
  );

  // Shared edge status/control — ONE definition rendered by BOTH the
  // project-level (single app) and per-service (compose) branches so the
  // "Set up edge" / "Edge ready" affordance is identical everywhere and never
  // duplicated. Returns null when the stack needs no server edge (not
  // self-hosted, not deployed, or no public route yet).
  const renderEdgeControl = (): React.ReactNode => {
    // Cloud-owned projects route through the Oblien edge, not this box's OpenResty
    // — "Set up edge" / "Edge ready" is self-hosted-only, so hide it for cloud.
    if (!edgeDeployment) return null;
    if (checkingEdge || refreshing) {
      return (
        <ActionButton
          label={t.projectSettings.domains.edge.checking}
          icon={"spinner"}
          spinning
          disabled
        />
      );
    }
    if (edgeError || !edge) {
      return <ActionButton label={t.projectSettings.domains.edge.recheck} icon="refresh" onClick={checkEdge} />;
    }
    if (edge.staleUpstreams?.length) {
      return (
        <span className="inline-flex flex-wrap items-center gap-2">
          <span className="text-sm text-warning" title={edge.staleUpstreams.join(", ")}>
            {t.projectSettings.domains.edge.staleUpstream}
          </span>
          <ActionButton
            label={t.projects.routingRetry.retry}
            icon="refresh"
            onClick={retryRouting}
            disabled={!!routingOperation?.running || !!projectData.awaitingDecision}
          />
        </span>
      );
    }
    if (edge.ready) {
      return (
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-success-bg px-3 py-2 text-[13px] font-medium text-success">
            <UiIcon name="shield-check" className="size-3.5" />
            {t.projectSettings.domains.edge.ready}
          </span>
          <button
            type="button"
            onClick={checkEdge}
            className="text-[12px] text-muted-foreground transition-colors hover:text-foreground"
          >
            {t.projectSettings.domains.edge.recheck}
          </button>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-2">
        <ActionButton
          label={t.projectSettings.domains.edge.setUp}
          icon={"shield-check"}
          onClick={openEdge}
        />
        {(edge.classification === "known" || edge.classification === "unknown") && (
          <span className="text-[12px] text-warning">
            {t.projectSettings.domains.edge.foreignProxyHint}
          </span>
        )}
      </span>
    );
  };

  // Cold-start access point reads the server-computed canonical URL (context
  // `access`): localhost only when the project is genuinely local, a real host
  // if a verified domain exists (even one project-level publicEndpoints dropped
  // for a transiently-unset port), and null when a server/cloud project has no
  // domain yet — so this surface never invents a misleading localhost.
  const currentUrl = hasDomain ? primaryDomainName : (access.host ?? "");
  const currentHref = hasDomain ? `https://${primaryDomainName}` : (access.url ?? "#");
  const isManagedHostDomain = hasDomain && primaryDomainName.endsWith(`.${baseDomain}`);

  // No-route reachability: when this dashboard is a desktop app managing a remote
  // server, a project with no domain (`access.kind === "none"`) is still openable
  // by forwarding its runtime port over the SSH tunnel — the same mechanism the
  // connection card uses for app addresses. Never shown for cloud, a web
  // dashboard, or a genuinely local project (that one has a real localhost URL).
  const { canForward: canForwardLocal, forward: forwardLocal } = useLocalhostForward({
    serverId: projectData.serverId,
    deployTarget: projectData.deployTarget,
  });
  const [openingLocal, setOpeningLocal] = useState(false);
  const runtimeForwardPort = Number(projectRuntimePort) || Number(projectData.port) || 0;
  const canOpenLocal = access.kind === "none" && canForwardLocal && runtimeForwardPort > 0;
  const openOnLocalhost = async () => {
    if (!runtimeForwardPort || openingLocal) return;
    setOpeningLocal(true);
    try {
      await forwardLocal(runtimeForwardPort, "open");
    } finally {
      setOpeningLocal(false);
    }
  };
  useEffect(() => {
    setPublicEndpoints(draftPublicEndpoints);
  }, [draftPublicEndpoints]);

  const domainMeta = useMemo(() => {
    const m = t.projectSettings.domains.meta;
    if (!hasDomain) {
      // A server/cloud project with no domain yet is NOT a localhost endpoint —
      // say "no domain" instead of advertising an unreachable localhost.
      const noDomainYet = access.kind === "none";
      return {
        title: m.accessTitle,
        subtitle: noDomainYet ? t.projectSettings.domains.add.description : m.accessSubtitle,
        typeLabel: m.local,
        statusLabel: noDomainYet ? t.projects.sidebar.noDomain : m.availableOnMachine,
        statusTone: "neutral" as const,
      };
    }

    if (isManagedHostDomain) {
      return {
        title: m.primaryTitle,
        subtitle:
          domainSummaries.length > 1
            ? interpolate(m.primaryAcross, { count: String(domainSummaries.length) })
            : m.hostManaged,
        typeLabel: primaryProjectDomain?.typeLabel || t.projectSettings.domains.typeFree,
        statusLabel: primaryProjectDomain?.status.label || t.projectSettings.domains.status.verified,
        statusTone: primaryProjectDomain?.status.tone || ("success" as const),
      };
    }

    return {
      title: m.primaryTitle,
      subtitle:
        domainSummaries.length > 1
          ? interpolate(m.primaryAcross, { count: String(domainSummaries.length) })
          : m.customProduction,
      typeLabel: primaryProjectDomain?.typeLabel || t.projectSettings.domains.typeCustom,
      statusLabel: primaryProjectDomain?.status.label || t.projectSettings.domains.status.pending,
      statusTone: primaryProjectDomain?.status.tone || ("warning" as const),
    };
  }, [hasDomain, isManagedHostDomain, domainSummaries.length, primaryProjectDomain, access.kind, t]);

  // The previous live SSL fetch (deployApi.sslStatus) only ran for the
  // primary domain — useless for multi-domain projects, redundant for
  // single-domain projects since `domain.sslStatus` on the row carries
  // the same info. Each DomainOverviewCard now reads ssl directly from
  // its own DB row via resolveDomainSsl(), so no per-page fetch is
  // needed and adding domains stays free of N extra HTTP calls.

  useEffect(() => {
    if (!editingRouteServiceId) return;
    if (!services.some((service) => service.id === editingRouteServiceId)) {
      setEditingRouteTarget(null);
    }
  }, [editingRouteServiceId, services]);

  // Seed the selected endpoint, not the service's primary. Background refreshes
  // must not clobber an in-progress draft.
  useEffect(() => {
    const svc = services.find((s) => s.id === editingRouteServiceId);
    const endpoints = svc ? configuredServiceEndpoints(svc).map(toEditablePublicEndpoint) : [];
    const endpoint = endpoints.find((route) =>
      resolvePublicEndpointHostname(route, baseDomain) === editingRouteTarget?.hostname.toLowerCase());
    if (!endpoint) {
      setRouteDraft(null);
      return;
    }
    // Edit the selected hostname and its own www pair together. Other ports and
    // domains stay outside the draft and are merged from a fresh service read.
    const pair = endpoint.domainType === "custom" ? getWwwDomainRouting(endpoints, endpoint.customDomain) : null;
    const selected = new Set([endpoint.id, pair?.bare?.id, pair?.www?.id]);
    const configured = endpoints.filter((route) => selected.has(route.id));
    const draft = configured.map((route) => {
      const row = findLoadedDomainRow(domainsData.domains, resolvePublicEndpointHostname(route, baseDomain));
      const domain = !row?.serviceId || row.serviceId === svc?.id ? row : undefined;
      return {
        ...route,
        // Older API-created redirects can live only on the domain row. Keep
        // their effective behavior in the editor while comparing fresh service
        // reads against the original service configuration below.
        redirectTo: route.redirectTo ?? (typeof domain?.redirectTo === "string" ? domain.redirectTo : ""),
        redirectStatus: route.redirectStatus ?? (typeof domain?.redirectStatus === "number" ? domain.redirectStatus : 301),
      };
    });
    originalRouteDraft.current = { configured, editable: draft };
    setRouteDraft(draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingRouteTarget]);

  // Use the live project binding on the API. The next deployment may target
  // a different server. Cloud-owned projects obtain records on connect.
  useEffect(() => {
    // Hide the previous destination's records during the debounce and lookup.
    setPreviewedRecords([]);
    if (!showCustomDomainSection || !selfHosted || isCloudProject || !id || newDomainType !== "custom") return;
    const trimmed = newDomain.trim().toLowerCase();
    const baseLower = baseDomain.toLowerCase();
    const looksValid =
      trimmed.length > 0 &&
      trimmed.includes(".") &&
      !trimmed.startsWith(".") &&
      !trimmed.endsWith(".") &&
      !/^\d+\.\d+\.\d+\.\d+$/.test(trimmed) &&
      trimmed !== baseLower &&
      !trimmed.endsWith(`.${baseLower}`);

    if (!looksValid) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await domainsApi.previewRecords(trimmed, effectiveIncludeWww, undefined, id);
        if (!cancelled && result?.data?.records) setPreviewedRecords(result.data.records);
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `includeWww` is a real dependency: toggling it changes WHICH records the
    // user has to add, so the panel must re-fetch instead of showing the apex
    // record alone while the toggle says www is included.
  }, [id, projectData.activeDeploymentId, projectData.serverId, newDomain, newDomainType, selfHosted, isCloudProject, showCustomDomainSection, baseDomain, effectiveIncludeWww]);

  // Add a domain = add a ROUTE (the same model services use): pick free/custom,
  // the host, and the port (server) / path (static) it maps to. It lands in the
  // project's publicEndpoints so it shows in the list below and is fully
  // operable. Custom domains are created PENDING (backend: syncProjectPublicRoutes)
  // and must be DNS-verified before they go live; we surface their records +
  // Verify via the connect call, which returns the real domain-row id.
  const handleSubmitDomains = async () => {
    const host = newDomain.trim().toLowerCase();
    if (!host) return;
    const isCustom = newDomainType === "custom";
    const portValue = newDomainPort.trim();

    // `www.x` is a legitimate hostname to add on its own — refuse it only when THIS
    // project already has that exact row, which is the real error (a duplicate).
    // This used to reject every typed `www.` on the grounds that the "Include www"
    // toggle owned it; the toggle created nothing (#289), so the rule blocked the
    // only workaround users had.
    if (isCustom && domainsData.domains.some((d: any) => (d.domain ?? d.hostname) === host)) {
      showToast(t.projectSettings.domains.add.noWww, "error", t.projectSettings.domains.toast.addDomainTitle);
      return;
    }

    if (hasProjectServer) {
      const portNum = Number(portValue);
      if (!portValue || !Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
        showToast(t.projectSettings.domains.toast.enterPort, "error", t.projectSettings.domains.toast.addDomainTitle);
        return;
      }
    }

    setIsSubmitting(true);
    try {
      let newDnsSetup: { domainId: string; hostname: string } | null = null;
      // Custom: create the pending row + get its DNS records + real verify id
      // up front. persist (below) then attaches the port and lists it; the
      // backend keeps it pending until /verify.
      if (isCustom) {
        const result = await projectsApi.connectDomain(id, {
          domain: host,
          includeWww: effectiveIncludeWww,
          externalIngress,
          ...(useOperatorOrigin && { operatorManagedOrigin: true }),
          sslChallenge: effectiveSslChallenge,
        });
        if (!result.success) {
          showToast(
            result.error || t.projectSettings.domains.toast.addDomainFailed,
            "error",
            result.message || t.projectSettings.domains.toast.addDomainFailedTitle,
          );
          return;
        }
        if (result.records?.records) setDnsRecords(result.records.records);
        if (result.domain?.id && selfHosted && !isCloudProject && !externalIngress && effectiveSslChallenge === "dns-01") {
          newDnsSetup = { domainId: result.domain.id, hostname: host };
        }
        // Track EVERY row the connect created. `result.www` is the sibling's own
        // row (its own verify, its own cert); `wwwError` means it couldn't be
        // claimed at all — say so instead of leaving the toggle looking successful.
        setPendingVerifyDomains([
          ...(typeof result.domain?.id === "string"
            ? [{ id: result.domain.id as string, hostname: host }]
            : []),
          ...(result.www?.id ? [{ id: result.www.id as string, hostname: result.www.hostname as string }] : []),
        ]);
        if (result.wwwError) {
          showToast(result.wwwError, "error", t.projectSettings.domains.toast.addDomainFailedTitle);
        }
      }

      const target = hasProjectServer
        ? { port: portValue }
        : { targetPath: newDomainPath.trim() || "/" };
      const nextEndpoint = createPublicEndpoint({
        domainType: newDomainType,
        ...(isCustom ? { customDomain: host } : { domain: host }),
        ...target,
      });
      // The www variant must be in THIS save, not just in the domain table:
      // `syncProjectPublicRoutes` deletes every project-level domain row the
      // submitted endpoint list omits (project-route-store.ts:108), so a row the
      // connect call just minted would be removed by the save that follows it.
      // publicEndpoints is the source of truth for routing — the variant has to be
      // in it to survive, verify, and get a cert of its own.
      //
      // Same reason `redirectTo` is repeated here even though the connect call
      // already set it on the row: an OMITTED redirect clears one, so leaving it out
      // would wipe the 301 a request later and quietly serve the app on both hosts.
      const wwwEndpoint =
        isCustom && effectiveIncludeWww && !host.startsWith("www.")
          ? createPublicEndpoint({
              domainType: newDomainType,
              customDomain: `www.${host}`,
              redirectTo: host,
              redirectStatus: 301,
              ...target,
            })
          : null;
      const label = isCustom ? host : `${host}.${baseDomain}`;
      const ok = await persistPublicEndpoints(
        [...publicEndpoints, nextEndpoint, ...(wwwEndpoint ? [wwwEndpoint] : [])],
        isCustom
          ? interpolate(t.projectSettings.domains.toast.addedCustom, { label })
          : interpolate(t.projectSettings.domains.toast.addedFree, { label }),
        { deferHttps: !!newDnsSetup },
      );
      if (!ok) return;

      if (newDnsSetup) {
        setDnsSetup(newDnsSetup);
        setShowCustomDomainSection(false);
        setDnsRecords([]);
        setPendingVerifyDomains([]);
      }

      // Reset the form. Keep the panel open for custom (DNS records + Verify);
      // free has nothing to verify, so collapse it.
      setNewDomain("");
      setNewDomainPort(projectRuntimePort);
      setNewDomainPath("/");
      setIncludeWww(false);
      setExternalIngress(false);
      setOperatorOrigin(false);
      if (!isCustom) {
        setShowCustomDomainSection(false);
        setDnsRecords([]);
        setPendingVerifyDomains([]);
      }
    } catch (err) {
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to add domain:", err);
      showToast(getApiErrorMessage(err) || t.projectSettings.domains.toast.addDomainFailed, "error", t.projectSettings.domains.toast.addDomainFailedTitle);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopy = async (text: string) => {
    if (!text) return;
    await copyText(text);
    showToast(t.projectSettings.domains.toast.copied, "success");
  };

  const beginCheck = (domainId: string, kind: CheckKind) => {
    const checks = activeChecks.current;
    if (checks.has(domainId) || checks.size >= DOMAIN_VERIFY_CONCURRENCY) return;
    const start = () => {
      if (checks !== activeChecks.current) return;
      checks.set(domainId, kind);
      setVerifying(new Map(checks));
      setVerifyFailures((previous) => {
        if (!previous.has(domainId)) return previous;
        const next = new Map(previous);
        next.delete(domainId);
        return next;
      });
    };
    const settle = () => {
      if (checks !== activeChecks.current) return;
      checks.delete(domainId);
      setVerifying(new Map(checks));
      invalidateProjectCaches(id);
    };
    start();
    return { start, settle, current: () => checks === activeChecks.current };
  };

  const startVerify = (domainId: string, hostname: string) => {
    if (usesDnsSetup(hostname)) {
      setDnsSetup({ domainId, hostname });
      return;
    }
    const check = beginCheck(domainId, "domain");
    if (!check) return;
    if (selfHosted && !isCloudProject) {
      openVerifyModal(domainId, { hostname, onStart: check.start, onSettled: check.settle });
      return;
    }
    const copy = t.projectSettings.domains;
    void domainsApi.verify(domainId).then((result) => {
      if (!check.current()) return;
      if (result.verified) {
        showToast(result.message || interpolate(copy.toast.verifiedSuccess, { hostname }), "success", copy.toast.verifiedTitle);
      } else {
        setVerifyFailures((previous) => new Map(previous).set(domainId, result));
        showToast(
          result.message || interpolate(copy.toast.verifyNotYet, { hostname }),
          result.dnsTargetUnconfirmed ? "info" : "error",
          result.dnsTargetUnconfirmed ? copy.status.dnsUnconfirmed : copy.toast.verifyFailedTitle,
        );
      }
    }).catch((err) => {
      if (!check.current()) return;
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to verify domain:", err);
      showToast(getApiErrorMessage(err) || copy.toast.verifyFailed, "error", copy.toast.verifyFailedTitle);
    }).finally(check.settle);
  };

  // Inline hint under the pending card after a failed verify. Self-hosted sends
  // an actionable ACME reason (certbot: DNS/firewall/proxy) — show it verbatim.
  // Only cloud, which still digs CNAME/TXT, falls back to the "not resolving"
  // copy naming the specific record.
  const verifyHintFor = (domainId?: string): string | null => {
    const verifyFailure = domainId && verifyFailures.get(domainId);
    if (!verifyFailure) return null;
    if (verifyFailure.message) return verifyFailure.message;
    const vm = t.projectSettings.domains.verifyMissing;
    if (!verifyFailure.cnameVerified && !verifyFailure.txtVerified) return vm.both;
    if (!verifyFailure.cnameVerified) return vm.cname;
    if (!verifyFailure.txtVerified) return vm.txt;
    return null;
  };

  // Live port reachability, fetched once per project. Best-effort: a failure
  // just leaves the hints off (the probe itself never blocks or false-positives).
  useEffect(() => {
    let cancelled = false;
    deployApi
      .checkPorts(id)
      .then((res) => {
        if (!cancelled) setPortChecks(res.data ?? []);
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
        if (!cancelled) setPortChecks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Match a live port issue to a card — by service id (compose) or
  // routed port (single-app). Only a definitive checked result yields a hint.
  const portHintFor = (mappedPort?: number, serviceId?: string): PortHint | null => {
    const match = portChecks.find(
      (c) =>
        getPortCheckIssue(c) !== null &&
        (serviceId ? c.serviceId === serviceId && c.port === mappedPort : c.serviceId == null && c.port === mappedPort),
    );
    return match
      ? {
          port: match.port,
          serviceName: match.serviceName,
          loopbackOnly: getPortCheckIssue(match) === "loopback-only",
        }
      : null;
  };

  // Static-output reachability, fetched once per static project (server apps
  // use the port check instead). Best-effort: a failure just leaves hints off.
  useEffect(() => {
    if (hasProjectServer) {
      setOutputChecks([]);
      return;
    }
    let cancelled = false;
    deployApi
      .checkOutput(id)
      .then((res) => {
        if (!cancelled) setOutputChecks(res.data ?? []);
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
        if (!cancelled) setOutputChecks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [id, hasProjectServer]);

  // Arriving via the sidebar's "Add domain" affordance: open the add-domain
  // form once the domains data has loaded, then clear the one-shot intent so it
  // doesn't reopen on a later visit. Mirrors handleToggleCustomDomain's open.
  useEffect(() => {
    if (serviceScope || pendingDomainAction !== "add" || domainsData.isLoading || servicesLoading) return;
    if (hasProjectLevelRouting) {
      setNewDomainPort(projectRuntimePort);
      setShowCustomDomainSection(true);
    } else {
      setAddRouteError(null);
      setShowAddRoute(true);
    }
    setPendingDomainAction(null);
  }, [pendingDomainAction, domainsData.isLoading, servicesLoading, hasProjectLevelRouting, projectRuntimePort, setPendingDomainAction, serviceScope]);

  /**
   * Match a static-output finding to a card by routed path, and say WHICH failure
   * it is.
   *
   * This used to test only `!c.found`, so the two most common static 404s rendered
   * nothing at all: a doc-root that exists with no index file (computed as
   * `hasIndex`, warned about in the build log, then dropped here), and a path the
   * edge answers with a 404/5xx.
   *
   * Precedence mirrors the server's `outputFindingIsBroken`: an edge that PROVES it
   * serves overrides a missing index.html, because `cleanUrls` resolves `/about`
   * from `about.html` with no index anywhere. An absent `served` (every record
   * written before the HTTP half existed) falls back to the filesystem rule.
   */
  const outputHintFor = (targetPath?: string): OutputHint | null => {
    if (!targetPath) return null;
    const c = outputChecks.find((x) => x.checked && x.path === targetPath);
    if (!c) return null;
    if (!c.found) return { path: c.path, kind: "missing" };
    if (c.served === false) return { path: c.path, kind: "notServed", status: c.status };
    if (!c.hasIndex && c.served !== true) return { path: c.path, kind: "noIndex" };
    return null;
  };

  const handleRenewDomainSsl = async (hostname: string) => {
    // Guard: ignore re-clicks on the same row while a renew is in flight.
    if (renewingHostname) return;
    setRenewingHostname(hostname);
    try {
      const result = await deployApi.sslRenew(hostname, false);

      if (result.success) {
        showToast(interpolate(t.projectSettings.domains.toast.sslRenewed, { hostname }), "success");
      } else if (result.pending) {
        showToast(result.message, "info");
      } else {
        showToast(
          result.message || result.error || interpolate(t.projectSettings.domains.toast.sslRenewFailed, { hostname }),
          "error",
          result.message,
        );
      }
    } catch (error) {
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to renew SSL:", error);
      // Surface the REAL server-side reason (e.g. "certbot: command not found",
      // ACME DNS/reachability errors) instead of a generic string — the API
      // returns it on the ApiError body and getApiErrorMessage walks it out.
      showToast(
        getApiErrorMessage(error, interpolate(t.projectSettings.domains.toast.sslRenewFailed, { hostname })),
        "error",
        t.projectSettings.domains.toast.sslTitle,
      );
    } finally {
      setRenewingHostname(null);
      invalidateProjectCaches(id);
    }
  };

  // Read-only "is the cert actually issued + valid on the server?" check. No
  // certbot, no rate-limit cost. Recovers a row stuck on "Provisioning" once the
  // Let's Encrypt cert is in place, and confirms an existing cert after a deploy.
  const handleRecheckSsl = async (domainId: string, hostname: string) => {
    const check = beginCheck(domainId, "ssl");
    if (!check) return;
    try {
      const res = await domainsApi.verifySsl(domainId);
      if (!check.current()) return;
      const status = res?.data?.sslStatus;
      if (status === "active" && res.data.verified) {
        showToast(interpolate(t.projectSettings.domains.toast.sslVerified, { hostname }), "success", t.projectSettings.domains.toast.sslTitle);
      } else {
        showToast(
          res.data.message || interpolate(t.projectSettings.domains.toast.sslNoCert, { hostname }),
          "error",
          t.projectSettings.domains.toast.sslTitle,
        );
      }
    } catch (error) {
      if (!check.current()) return;
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to recheck SSL:", error);
      showToast(getApiErrorMessage(error, interpolate(t.projectSettings.domains.toast.sslRecheckFailed, { hostname })), "error", t.projectSettings.domains.toast.sslTitle);
    } finally {
      check.settle();
    }
  };

  const handleUploadCert = async () => {
    if (!certUploadDomain || isUploadingCert) return;
    const { domainId, hostname } = certUploadDomain;
    if (!certPem.trim() || !keyPem.trim()) return;
    setIsUploadingCert(true);
    try {
      await domainsApi.uploadCertificate(domainId, { certPem: certPem.trim(), keyPem: keyPem.trim() });
      showToast(interpolate(t.projectSettings.domains.toast.certUploaded, { hostname }), "success", t.projectSettings.domains.toast.sslTitle);
      setCertUploadDomain(null);
      setCertPem("");
      setKeyPem("");
      invalidateProjectCaches(id);
    } catch (error) {
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to upload certificate:", error);
      showToast(
        getApiErrorMessage(error, interpolate(t.projectSettings.domains.toast.certUploadFailed, { hostname })),
        "error",
        t.projectSettings.domains.toast.sslTitle,
      );
    } finally {
      setIsUploadingCert(false);
    }
  };

  const handleStartEditingDomains = () => {
    setPublicEndpoints(draftPublicEndpoints);
    setIsEditingDomains(true);
  };

  const handleCancelEditingDomains = () => {
    if (isSavingPublicEndpoints) return;
    setPublicEndpoints(draftPublicEndpoints);
    setIsEditingDomains(false);
  };

  // A project with a deployment but NO public route yet has no edge (OpenResty)
  // installed — e.g. a just-migrated image-only services stack, or an
  // internal-only stack deployed with no domains. The first published route
  // needs the edge consent/install operation. Cloud owns its edge separately.
  const isEdgeless = () =>
    selfHosted &&
    !isCloudProject &&
    !!projectData.activeDeploymentId &&
    domainSummaries.length === 0 &&
    !services.some((s) => s.enabled && s.exposed);

  // Project and service saves finish through the same inline operation viewer.
  // Edge setup already verifies domains after preparing the proxy. An existing
  // edge uses the project's authorized routing/HTTPS retry, never a second ACME
  // implementation or an app rebuild. DNS-01 setup keeps its explicit flow.
  const publishSavedRoutes = (
    wasEdgeless: boolean,
    routes: readonly RoutingEndpoint[],
    previous: readonly RoutingEndpoint[],
    deferHttps = false,
  ) => {
    if (!projectData.activeDeploymentId || routes.length === 0) return;
    if (wasEdgeless) {
      openEdge();
      return;
    }
    if (deferHttps) return;
    const previousHosts = new Set(
      previous.map((route) => resolvePublicEndpointHostname(route, baseDomain)),
    );
    const addedCustomDomain = routes.some((route) => {
      const hostname = resolvePublicEndpointHostname(route, baseDomain);
      return (
        route.domainType === "custom" &&
        !!hostname &&
        !previousHosts.has(hostname) &&
        !usesDnsSetup(hostname)
      );
    });
    if (addedCustomDomain) retryRouting();
  };

  // Persist a specific ordering of the project's public endpoints. Endpoint
  // ORDER is the source of truth for the primary domain (index 0 → primary),
  // so both "Save changes" (edit) and "Set as primary" (reorder) route through
  // here — keeping the index-based badge and the persisted isPrimary flag in
  // lockstep. Returns false (with a toast) if any endpoint is incomplete.
  const persistPublicEndpoints = async (
    endpoints: PublicEndpoint[],
    successMessage = t.projectSettings.domains.toast.routingUpdated,
    options: { deferHttps?: boolean } = {},
  ): Promise<boolean> => {
    const wasEdgeless = isEdgeless();
    const payload = endpoints
      .map((endpoint) => buildPublicEndpointPayload(endpoint, hasProjectServer))
      .filter((endpoint): endpoint is NonNullable<ReturnType<typeof buildPublicEndpointPayload>> => endpoint !== null);

    // Reject INCOMPLETE endpoints (a row that didn't map), but ALLOW an empty set
    // — removing every domain is a valid "internal-only / no public route" state.
    if (payload.length !== endpoints.length) {
      showToast(t.projectSettings.domains.toast.completeEndpoints, "error", t.projectSettings.domains.toast.domainsTitle);
      return false;
    }

    const primaryPort = hasProjectServer && payload[0] && "port" in payload[0]
      ? payload[0].port
      : undefined;

    setIsSavingPublicEndpoints(true);
    try {
      await projectsApi.update(id, {
        publicEndpoints: payload,
        ...(typeof primaryPort === "number" ? { port: primaryPort } : {}),
      });

      setProjectData((prev) => ({
        ...prev,
        publicEndpoints: payload,
        ...(typeof primaryPort === "number" ? { port: primaryPort } : {}),
        options: {
          ...(prev.options || {}),
          ...(typeof primaryPort === "number" ? { productionPort: String(primaryPort) } : {}),
          hasServer: hasProjectServer,
        },
      }));

      // Optimistic rows for the cards, built by the shared rule in
      // optimistic-domain-row.ts — which is where the "never invent a row id"
      // invariant lives, and why: a fabricated id renders a Verify button that
      // 404s. The real rows arrive from the refetch triggered just below.
      await updateDomains(payload.map((endpoint, index) => {
        // The SHARED resolver, not a second copy — the same answer the redirect
        // target list and the save itself are built from, so a hostname can't be
        // resolved one way here and another way there.
        const hostname = resolvePublicEndpointHostname(endpoint, baseDomain);
        return buildOptimisticDomainRow({
          endpoint,
          hostname,
          existing: findLoadedDomainRow(domainsData.domains, hostname, endpoints[index]?.id),
          index,
        }) as (typeof domainsData.domains)[number];
      }));

      // Drop the cached project info so the next mount of Overview /
      // any hook consumer refetches with the new domain state.
      if (id) invalidateProjectCaches(id);
      showToast(successMessage, "success", t.projectSettings.domains.toast.domainsTitle);
      setIsEditingDomains(false);
      publishSavedRoutes(wasEdgeless, payload, draftPublicEndpoints, options.deferHttps);
      return true;
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.domains.toast.routingUpdateFailed), "error", t.projectSettings.domains.toast.domainsTitle);
      return false;
    } finally {
      setIsSavingPublicEndpoints(false);
    }
  };

  const handleSavePublicEndpoints = async () => {
    if (isSavingPublicEndpoints) return;
    // Free .<baseDomain> domains route through the Openship Cloud edge — block
    // the save (opening the connect-cloud modal) when one is present without a
    // cloud connection, so an edit can't persist a domain that can't route.
    if (publicEndpoints.some((e) => e.domainType === "free") && !(await freeNeedsCloud())) return;
    return persistPublicEndpoints(publicEndpoints);
  };

  // Make a project domain the primary one by moving its endpoint to index 0 and
  // persisting the new order (primary = first endpoint). Matches by domain-row
  // id, endpoint id, or resolved hostname so it works regardless of draft order.
  const handleSetPrimaryDomain = async (summary: DomainSummaryItem) => {
    if (summary.isPrimary) return;
    const idx = publicEndpoints.findIndex((ep) =>
      (!!summary.domainId && ep.id === summary.domainId) ||
      ep.id === summary.id ||
      resolveProjectEndpointHostname(ep, baseDomain)?.toLowerCase() === summary.hostname.toLowerCase(),
    );
    if (idx <= 0) return; // -1 = not found, 0 = already primary
    const reordered = [...publicEndpoints];
    const [chosen] = reordered.splice(idx, 1);
    reordered.unshift(chosen);
    setSettingPrimaryId(summary.id);
    try {
      setPublicEndpoints(reordered);
      await persistPublicEndpoints(reordered, t.projectSettings.domains.toast.primaryUpdated);
    } finally {
      setSettingPrimaryId(null);
    }
  };

  // Per-service domains have no endpoint order to reorder — primary is the
  // domain row's isPrimary flag. Flip it via the API, then reflect locally
  // (exactly one primary per project). getPrimaryByProject picks this up for
  // the project's canonical URL / analytics, and it survives
  // redeploys (service route registration preserves an existing isPrimary).
  const handleSetPrimaryServiceDomain = async (summary: DomainSummaryItem) => {
    if (!summary.domainId || summary.isPrimary) return;
    setSettingPrimaryId(summary.id);
    try {
      await domainsApi.setPrimary(summary.domainId);
      updateDomains(
        (Array.isArray(domainsData.domains) ? domainsData.domains : []).map((d: any) =>
          typeof d?.id === "string"
            ? { ...d, isPrimary: d.id === summary.domainId, primary: d.id === summary.domainId }
            : d,
        ),
      );
      if (id) invalidateProjectCaches(id);
      showToast(t.projectSettings.domains.toast.primaryUpdated, "success", t.projectSettings.domains.toast.domainsTitle);
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.domains.toast.setPrimaryFailed), "error", t.projectSettings.domains.toast.domainsTitle);
    } finally {
      setSettingPrimaryId(null);
    }
  };

  // Remove a domain/route straight from the ⋯ menu (single-app + per-service) —
  // no more digging through the edit modal. Backend drops the route + its edge
  // registration; the app/service keeps running. Inline confirm so a stray click
  // can't yank a live route.
  const handleDeleteDomain = (summary: DomainSummaryItem) => {
    setRemoveTarget(summary); // open the styled confirm modal (pending routes too)
  };

  const confirmRemoveRoute = async () => {
    const summary = removeTarget;
    if (!summary) return;
    setRemoving(true);
    try {
      if (summary.domainId) {
        // Persisted domain row → force-delete it (backend removeDomain always
        // drops the row + best-effort tears down the edge, atomically now).
        await domainsApi.remove(summary.domainId);
        if (dnsSetup?.domainId === summary.domainId) setDnsSetup(null);
        updateDomains(
          (Array.isArray(domainsData.domains) ? domainsData.domains : []).filter(
            (d: any) => d?.id !== summary.domainId,
          ),
        );
        await refreshServices();
        await Promise.resolve().then(() => onRoutesChanged?.()).catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
        });
        if (id) invalidateProjectCaches(id);
        showToast("Route removed.", "success", t.projectSettings.domains.toast.domainsTitle);
        setRemoveTarget(null);
      } else if (summary.serviceId) {
        const result = await servicesApi.get(id, summary.serviceId);
        if (!result.success) throw new Error(t.projectSettings.domains.toast.routeUpdateFailed);
        const remaining = configuredServiceEndpoints(result.service).filter((endpoint) =>
          resolvePublicEndpointHostname(endpoint, baseDomain) !== summary.hostname.toLowerCase());
        const ok = await handleServiceRouteUpdate(summary.serviceId, serviceEndpointsPatch(remaining, result.service.exposed));
        if (ok) setRemoveTarget(null);
      } else {
        // PENDING / endpoint-only route (no domain row) — drop it from the
        // project's publicEndpoints and persist. Reuses persistPublicEndpoints
        // (→ projectsApi.update → server reapplyProjectLiveRoutes tears the edge
        // down), the same canonical save the route editor uses. Match by id/host.
        const remaining = publicEndpoints.filter((e) => {
          const host =
            e.domainType === "custom"
              ? (e.customDomain ?? "")
              : e.domain
                ? `${e.domain}.${baseDomain}`
                : "";
          return e.id !== summary.id && host.toLowerCase() !== summary.hostname.toLowerCase();
        });
        const ok = await persistPublicEndpoints(remaining, "Route removed.");
        if (ok) setRemoveTarget(null);
      }
    } catch (error) {
      showToast(getApiErrorMessage(error, "Couldn't remove the route."), "error", t.projectSettings.domains.toast.domainsTitle);
    } finally {
      setRemoving(false);
    }
  };

  const projectLabel = projectData.slug || projectData.name || "project";

  const handleServiceRouteUpdate = async (
    serviceId: string,
    patch: Partial<ServiceInput>,
  ): Promise<boolean> => {
    const wasEdgeless = isEdgeless();
    const current = services.find((service) => service.id === serviceId);
    const previous = current ? configuredServiceEndpoints(current) : [];
    setRouteSavingServiceId(serviceId);
    try {
      const result = await servicesApi.update(id, serviceId, patch);
      if (!result.success) {
        throw new Error("Failed to update service route");
      }
      await refreshServices();
      invalidateProjectCaches(id);
      await Promise.resolve().then(() => onRoutesChanged?.()).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
      });
      showToast(t.projectSettings.domains.toast.routingUpdated, "success", t.projectSettings.domains.toast.domainsTitle);
      if (current?.enabled && (patch.exposed ?? current.exposed)) {
        publishSavedRoutes(
          wasEdgeless,
          patch.publicEndpoints ?? previous,
          current.exposed ? previous : [],
        );
      }
      return true;
    } catch (error) {
      errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/components/DomainSettings", "Failed to update service route:", error);
      showToast(getApiErrorMessage(error, t.projectSettings.domains.toast.routeUpdateFailed), "error");
      return false;
    } finally {
      setRouteSavingServiceId(null);
    }
  };

  // A port alone is ambiguous when multiple containers listen on the same
  // number. The service page always supplies its identity explicitly.
  const findServiceByPort = (port: string): Service | null => {
    const matches = services.filter((service) => servicePortTargets(service, baseDomain)
      .some((target) => target.port === Number(port) && target.protocol === "tcp"));
    return matches.length === 1 ? matches[0] : null;
  };

  const handleAddRoute = async () => {
    setAddRouteError(null);
    if (addRouteDraft.some(endpoint => endpoint.domainType === "free") && !(await freeNeedsCloud())) return;
    const target = addRouteServiceId ? addRouteService : findServiceByPort(addRouteDraft[0]?.port ?? "");
    if (!target) {
      setAddRouteError(t.projectDetail.services.detail.networking.selectService);
      return;
    }
    setAddRouteSaving(true);
    try {
      const added = addRouteDraft.map(endpoint => validatedPublicEndpointPayload(endpoint, true));
      if (added.some(endpoint => !endpoint || (!endpoint.redirectTo && !endpoint.port))) {
        setAddRouteError(t.projectSettings.domains.toast.completeEndpoints);
        return;
      }
      const endpoints = added as ServiceEndpoint[];
      const current = await servicesApi.get(id, target.id);
      if (!current.success) throw new Error(t.projectSettings.domains.toast.routeUpdateFailed);
      const saved = configuredServiceEndpoints(current.service);
      const hostname = resolvePublicEndpointHostname(endpoints[0], baseDomain);
      const hosts = new Set(saved.map(route => resolvePublicEndpointHostname(route, baseDomain)));
      for (const endpoint of endpoints) {
        const host = resolvePublicEndpointHostname(endpoint, baseDomain);
        if (hosts.has(host)) {
          setAddRouteError(t.projectSettings.domains.add.noWww);
          return;
        }
        hosts.add(host);
      }
      const ok = await handleServiceRouteUpdate(target.id, serviceEndpointsPatch([...saved, ...endpoints]));
      if (ok) {
        setShowAddRoute(false);
        setEditedRouteDraft(null);
        if (selfHosted && !isCloudProject && hostname?.startsWith("*.")) {
          // The service save owns domain creation. Read its actual row before
          // opening certificate setup; never invent a domain id from the host.
          try {
            const { data } = await domainsApi.list(id);
            const savedDomain = data.find((row) => row.hostname === hostname && row.serviceId === target.id);
            updateDomains(data.map((row) => ({ ...row, domain: row.hostname, primary: row.isPrimary })));
            if (savedDomain && !savedDomain.externalIngress && !savedDomain.manualSsl) {
              setDnsSetup({ domainId: savedDomain.id, hostname: savedDomain.hostname });
            }
          } catch (error) {
            showToast(getApiErrorMessage(error, t.projectSettings.domains.wildcard.loadFailed), "error");
          }
        }
      }
    } catch (error) {
      setAddRouteError(getApiErrorMessage(error, t.projectSettings.domains.toast.routeUpdateFailed));
    } finally {
      setAddRouteSaving(false);
    }
  };

  /** This project's domain rows, keyed by lowercased hostname. */
  const domainRowsByHostname: Map<string, any> = (() => {
    const domains = Array.isArray(domainsData.domains) ? domainsData.domains : [];
    return new Map(
      domains
        .filter((d: any) => typeof d?.hostname === "string" && d.hostname.trim())
        .map((d: any) => [d.hostname.toLowerCase(), d]),
    );
  })();

  const routingClaimsByHostname = new Map(
    (projectData.routingClaims ?? []).map((claim) => [claim.hostname.toLowerCase(), { ...claim, managedByOwner: true }]),
  );
  // Every configured endpoint gets its own card, including additional domains
  // on the same port and paused services that still need management.
  const serviceRouteCards: Array<{ service: Service; summary: DomainSummaryItem }> = (() => {
    return services.flatMap((service) => configuredServiceEndpoints(service).flatMap((endpoint) => {
        const hostname = resolvePublicEndpointHostname(endpoint, baseDomain);
        if (!hostname) return [];
        const candidate = domainRowsByHostname.get(hostname.toLowerCase());
        const domain =
          candidate?.serviceId && candidate.serviceId !== service.id ? null : candidate;
        const statusSource = domain ?? routingClaimsByHostname.get(hostname.toLowerCase());
        return [
          {
            service,
            summary: {
              id: `${service.id}:${hostname}`,
              domainId: typeof domain?.id === "string" ? domain.id : undefined,
              title: service.name,
              hostname,
              typeLabel:
                endpoint.domainType === "custom"
                  ? t.projectSettings.domains.typeCustom
                  : t.projectSettings.domains.typeFree,
              mappedLabel: interpolate(t.projectSettings.domains.portLabel, {
                port: String(endpoint.port),
              }),
              mappedPort: endpoint.port,
              serviceId: service.id,
              liveUrl: `https://${hostname}`,
              isPrimary: domain?.isPrimary ?? false,
              needsVerify: !!domain && domain.verified === false,
              ...domainRouteSettings(domain, endpoint),
              ...describeDomainStatus(statusSource, projectData, t, service.enabled && service.exposed),
              ssl: resolveDomainSsl(hostname, statusSource, baseDomain, t),
            },
          },
        ];
      }));
  })();

  /**
   * Domain rows this project HAS that no service card accounts for.
   *
   * The cards above are derived from `services`, with domains only decorating a
   * service they hostname-match. That means a project with domain rows but no
   * exposed service produced NO cards at all, and the tab read "No domains yet"
   * while the very same rows were driving the Production URL in the sidebar — the
   * domain was live, and invisible: unverifiable, un-editable, un-deletable here.
   *
   * The control-plane "Openship" project is the guaranteed case (it's an adopted
   * deployment with domain rows and no service rows), but any project whose domain
   * isn't attached to an exposed service hits it. A domain the project owns has to
   * be listed by the page that owns domains, whether or not a service claims it.
   */
  const orphanDomainCards: DomainSummaryItem[] = (() => {
    const claimed = new Set(serviceRouteCards.map(({ summary }) => summary.hostname.toLowerCase()));
    return [...domainRowsByHostname.entries()]
      .filter(([hostname]) => !claimed.has(hostname))
      .map(([hostname, domain]) => ({
        id: typeof domain?.id === "string" ? domain.id : hostname,
        domainId: typeof domain?.id === "string" ? domain.id : undefined,
        title: domain?.hostname ?? hostname,
        hostname: domain?.hostname ?? hostname,
        typeLabel:
          domain?.domainType === "custom"
            ? t.projectSettings.domains.typeCustom
            : t.projectSettings.domains.typeFree,
        mappedLabel: domain.port ? interpolate(t.projectSettings.domains.portLabel, { port: String(domain.port) }) : "",
        mappedPort: Number(domain.port) || undefined,
        serviceId: typeof domain.serviceId === "string" ? domain.serviceId : undefined,
        liveUrl: `https://${domain?.hostname ?? hostname}`,
        isPrimary: domain?.isPrimary ?? false,
        needsVerify: domain?.verified === false,
        ...domainRouteSettings(domain),
        ...describeDomainStatus(domain, projectData, t),
        ssl: resolveDomainSsl(hostname, domain, baseDomain, t),
      }));
  })();

  /** Cards actually rendered — gates "Set as primary", which needs a choice. */
  const totalRouteCards = serviceRouteCards.length + orphanDomainCards.length;
  const inServiceScope = (summary: DomainSummaryItem) => serviceScope
    ? summary.serviceId === serviceScope.serviceId && (!portFilter || summary.mappedPort === portFilter)
    : !applicationScope || !summary.serviceId;
  const visibleServiceRoutes = serviceRouteCards.filter(({ summary }) => inServiceScope(summary));
  const visibleOrphanRoutes = orphanDomainCards.filter(inServiceScope);

  // Destination-specific certificate actions extend the shared route menu.
  const buildDomainMenuActions = (opts: {
    domain: DomainSummaryItem;
    isManagedRow: boolean;
    isRenewing: boolean;
    isRechecking: boolean;
  }): MenuAction[] => {
    const { domain, isManagedRow, isRenewing, isRechecking } = opts;
    const m = t.projectSettings.domains.menu;
    const items: MenuAction[] = [];
    // Verify is NOT in this menu — pending cards render a direct inline Verify
    // button instead (see DomainOverviewCard), so it's never a scavenger hunt.
    //
    // Which SSL actions show depends on WHO owns TLS for the row:
    //   • self-hosted custom domain → certbot on this box: Renew, Recheck, and
    //     BYO/Origin-CA upload.
    //   • cloud / managed-edge row (Oblien) → TLS is auto-provisioned + renewed
    //     by the edge, so only a read-only Recheck is meaningful (proxied to the
    //     cloud via cloudDomainProxy — the "handover to Oblien"). No certbot
    //     renew, no BYO upload (the backend refuses uploadCert on cloud anyway).
    //   • self-hosted FREE .opsh.io → its cert lives on the cloud edge, but the
    //     request isn't proxied from a self-hosted box, so a local certbot
    //     recheck would mislead ("provisioning" for a cert that's actually live
    //     on Oblien) — skip recheck there rather than show a wrong result.
    const sslActionable = !domain.operatorManagedOrigin && !domain.needsVerify && !!domain.domainId;
    const certbotOwned = !isCloudProject && !isManagedRow; // self-hosted custom domain
    const canRecheck = isCloudProject || !isManagedRow; // everything except self-hosted free
    //   • BYO / external-ingress row → TLS terminates at the operator's own
    //     proxy, so `manageDomainSsl` answers `not_local` for renew and the button
    //     would silently do nothing. Uploading an Origin-CA cert IS still the right
    //     action there (that's what secures the origin hop), so only renew goes.
    const canRenew = certbotOwned && !domain.externalIngress;
    if (domain.domainId && usesDnsSetup(domain.hostname)) {
      items.push({
        id: "dns-https", label: t.projectSettings.domains.wildcard.title,
        icon: <UiIcon name="shield-check" className="size-4" />,
        onClick: () => setDnsSetup({ domainId: domain.domainId!, hostname: domain.hostname }),
      });
    }
    if (sslActionable && canRenew) {
      items.push({
        id: "renew",
        label: isRenewing ? m.renewing : m.renewSsl,
        icon: <UiIcon name="shield-alert" className={isRenewing ? "size-4 animate-spin" : "size-4"} />,
        onClick: () => usesDnsSetup(domain.hostname)
          ? setDnsSetup({ domainId: domain.domainId!, hostname: domain.hostname, renew: true })
          : void handleRenewDomainSsl(domain.hostname),
        disabled: isRenewing,
      });
    }
    if (sslActionable && canRecheck) {
      items.push({
        id: "recheck",
        label: isRechecking ? m.rechecking : m.recheckSsl,
        icon: <UiIcon name="refresh" className={isRechecking ? "size-4 animate-spin" : "size-4"} />,
        onClick: () => void handleRecheckSsl(domain.domainId!, domain.hostname),
        disabled: isRechecking || atCheckLimit,
      });
    }
    if (sslActionable && certbotOwned) {
      items.push({
        id: "upload-cert",
        label: m.uploadCert,
        icon: <UiIcon name="shield-check" className="size-4" />,
        onClick: () => setCertUploadDomain({ domainId: domain.domainId!, hostname: domain.hostname }),
      });
    }
    return items;
  };

  // ONE route card, rendered by BOTH the project-level and per-service grids so
  // a single-app domain and a compose service route look identical. The caller
  // supplies only what differs: the edit target (`onEdit`) and whether
  // set-primary applies (`onSetPrimary`). Everything else — verify, SSL menu,
  // hints — is shared.
  const renderRouteCard = (
    item: DomainSummaryItem,
    // `onEdit` is optional: a domain with no service behind it has no route to
    // edit, and offering the action would open an editor for a service that
    // doesn't exist. Everything else on the card still applies.
    opts: { onEdit?: () => void; onSetPrimary?: () => void },
  ): React.ReactNode => {
    const canVerify =
      item.needsVerify && !!item.domainId && item.diagnosis?.retryAction === "verify";
    // An SSL action (renew / recheck) lives in the ⋯ menu, but the menu closes the
    // instant it's clicked — so its spinner-label never gets a chance to show and
    // the operator sees nothing happen for the several seconds certbot takes. Mirror
    // the inline Verify pattern: surface the in-flight state on the CARD itself.
    const checking = !!item.domainId && verifying.get(item.domainId) === "domain";
    const isRenewing = renewingHostname === item.hostname;
    const isRechecking = !!item.domainId && verifying.get(item.domainId) === "ssl";
    const menuActions = buildDomainMenuActions({
      domain: item,
      isManagedRow: item.hostname.toLowerCase().endsWith(`.${baseDomain}`),
      isRenewing,
      isRechecking,
    });
    if (projectData.activeDeploymentId && !projectData.awaitingDecision) {
      menuActions.push({
        id: "retry-routing",
        label: t.projects.routingRetry.retry,
        icon: <UiIcon name="refresh" className="size-4" />,
        onClick: retryRouting,
        disabled: !!routingOperation?.running,
      });
    }
    return (
      <DomainOverviewCard
        key={item.id}
        domain={item}
        originControl={supportsOperatorOrigin && item.domainId && item.externalIngress && !item.redirectTo && !item.manualSsl ? (
          <OriginRouteSwitch checked={!!item.operatorManagedOrigin} disabled={savingOrigin}
            onChange={(checked) => void saveOrigin(item.hostname, checked)} />
        ) : undefined}
        responseRoutes={item.domainId && !isCloudProject && selfHosted &&
          projectData.deployTarget !== "cluster" && !item.externalIngress && !item.redirectTo &&
          !item.hostname.toLowerCase().endsWith(`.${baseDomain}`) ? (
          <DomainResponseRoutes key={item.domainId} projectId={String(id)} domainId={item.domainId} hostname={item.hostname} />
        ) : undefined}
        protectionControl={<RouteProtectionButton hostname={item.hostname} projectId={String(id)}
          unsupported={isCloudProject || projectData.deployTarget === "cluster" || !selfHosted || !!item.externalIngress || item.hostname.endsWith(`.${baseDomain}`) || item.hostname.startsWith("*.")} />}
        actions={{ ...opts, isSettingPrimary: settingPrimaryId === item.id, onRemove: () => void handleDeleteDomain(item) }}
        menuActions={menuActions}
        sslActionBusy={isRenewing || isRechecking}
        sslActionLabel={
          isRenewing
            ? t.projectSettings.domains.menu.renewing
            : t.projectSettings.domains.menu.rechecking
        }
        onVerify={canVerify ? () => startVerify(item.domainId!, item.hostname) : undefined}
        verifyLabel={usesDnsSetup(item.hostname) ? t.projectSettings.domains.wildcard.title : undefined}
        onRetryDiagnosis={
          item.diagnosis?.retryAction === "retry_routing"
            ? retryRouting
            : item.domainId && item.diagnosis?.retryAction === "verify"
              ? () => startVerify(item.domainId!, item.hostname)
              : item.domainId && item.diagnosis?.retryAction === "verify_ssl"
                ? () => void handleRecheckSsl(item.domainId!, item.hostname)
                : undefined
        }
        retryBusy={!!routingOperation?.running || checking || isRenewing || isRechecking}
        verificationLimited={atCheckLimit && !checking && !usesDnsSetup(item.hostname)}
        onRetryRouting={
          item.diagnosis?.retryAction === "retry_routing" ? retryRouting : undefined
        }
        verifying={checking}
        verifyHint={canVerify ? verifyHintFor(item.domainId) : null}
        autoOpenRecords={canVerify && !!item.domainId && verifyFailures.has(item.domainId)}
        loadRecords={canVerify && !usesDnsSetup(item.hostname) ? () => domainsApi.records(item.domainId!).then((r) => r.data.records) : undefined}
        onCopy={handleCopy}
        portHint={portHintFor(item.mappedPort, item.serviceId)}
        outputHint={outputHintFor(item.targetPath)}
        ingressSettings={
          item.domainId && !item.operatorManagedOrigin &&
          projectData.serverId &&
          !isCloudProject &&
          !item.hostname.toLowerCase().endsWith(`.${baseDomain}`)
            ? {
                serverId: projectData.serverId,
                onChanged: () => {
                  invalidateProjectCaches(id);
                  router.refresh();
                },
              }
            : undefined
        }
      />
    );
  };

  const editingRouteService =
    services.find((service) => service.id === editingRouteServiceId) ?? null;
  const routeDirty = Boolean(
    routeDraft && JSON.stringify(routeDraft.map((route) => validatedPublicEndpointPayload(route, true))) !==
      JSON.stringify(originalRouteDraft.current.editable.map((route) => validatedPublicEndpointPayload(route, true))),
  );
  const routeSaving = editingRouteService ? routeSavingServiceId === editingRouteService.id : false;

  const handleSaveRoute = async () => {
    if (!editingRouteService || !editingRouteTarget || !routeDraft || routeSaving) return;
    // A free route rides the cloud edge — gate the save behind connect-cloud.
    if (routeDraft.some((route) => route.domainType === "free") && !(await freeNeedsCloud())) return;
    const payloads = routeDraft.map((route) => validatedPublicEndpointPayload(route, true));
    if (payloads.some((payload) => !payload || (!payload.redirectTo && (!payload.port || !Number.isInteger(payload.port))))) {
      showToast(t.projectSettings.domains.toast.completeEndpoints, "error");
      return;
    }
    setRouteSavingServiceId(editingRouteService.id);
    try {
      const current = await servicesApi.get(id, editingRouteService.id);
      if (!current.success) throw new Error(t.projectSettings.domains.toast.routeUpdateFailed);
      const endpoints = configuredServiceEndpoints(current.service);
      const original = originalRouteDraft.current.configured;
      const originalHosts = new Set(original.map((route) => resolvePublicEndpointHostname(route, baseDomain)));
      for (const route of original) {
        const saved = endpoints.find((item) => resolvePublicEndpointHostname(item, baseDomain) === resolvePublicEndpointHostname(route, baseDomain));
        if (!saved || JSON.stringify(validatedPublicEndpointPayload(toEditablePublicEndpoint(saved), true)) !==
          JSON.stringify(validatedPublicEndpointPayload(route, true))) {
          throw new Error(t.projectDetail.services.detail.networking.routeChanged);
        }
      }
      const index = endpoints.findIndex((route) => originalHosts.has(resolvePublicEndpointHostname(route, baseDomain)));
      const next = endpoints.filter((route) => !originalHosts.has(resolvePublicEndpointHostname(route, baseDomain)));
      const hosts = new Set(next.map((route) => resolvePublicEndpointHostname(route, baseDomain)));
      for (const route of payloads) {
        const hostname = resolvePublicEndpointHostname(route!, baseDomain);
        if (hosts.has(hostname)) throw new Error(t.projectSettings.domains.add.noWww);
        hosts.add(hostname);
      }
      // An omitted redirect preserves legacy domain-row redirects in service
      // updates. Explicitly clear it when this editor chooses to serve the app.
      const edited = (payloads as ServiceEndpoint[]).map((route) => ({ ...route, redirectTo: route.redirectTo ?? "" }));
      next.splice(index, 0, ...edited);
      const ok = await handleServiceRouteUpdate(editingRouteService.id, serviceEndpointsPatch(next, current.service.exposed));
      if (ok) setEditingRouteTarget(null);
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.domains.toast.routeUpdateFailed), "error");
    } finally {
      setRouteSavingServiceId(null);
    }
  };

  const hasMultipleProjectDomains = domainSummaries.length > 1;
  // Toggling "Hide setup" should also wipe in-flight connect/verify state
  // so reopening the panel starts fresh instead of resurrecting the
  // previous attempt's records and Verify button. Without this, a user
  // who closes the panel after connecting `acme.com`, then clicks Add
  // domain again, sees `acme.com`'s pending records — confusing.
  const handleToggleCustomDomain = () => {
    if (showCustomDomainSection) {
      setShowCustomDomainSection(false);
      setDnsRecords([]);
      setPreviewedRecords([]);
      setPendingVerifyDomains([]);
      setNewDomain("");
      setNewDomainType("custom");
      setNewDomainPort("");
      setIncludeWww(false);
    } else {
      // Seed the port with the project's runtime port — for a single-app
      // server every domain routes to the same process, so this is the
      // right default; the user can still change it.
      setNewDomainPort(projectRuntimePort);
      setShowCustomDomainSection(true);
    }
  };
  const singleDomainActions = (
    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
      {currentHref !== "#" ? (
        <ActionButton href={currentHref} label={t.projectSettings.domains.actions.visit} icon={"arrow-up-right"} />
      ) : null}
      {canOpenLocal ? (
        <ActionButton
          label={t.projects.connections.openLocalhost}
          icon={openingLocal ? "spinner" : "devices"}
          spinning={openingLocal}
          disabled={openingLocal}
          onClick={openOnLocalhost}
        />
      ) : null}
      {hasProjectLevelRouting ? (
        <ActionButton label={t.projectSettings.domains.actions.editDomains} icon={"edit"} onClick={handleStartEditingDomains} />
      ) : null}
      <ActionButton
        label={showCustomDomainSection ? t.projectSettings.domains.actions.hideSetup : t.projectSettings.domains.actions.addDomain}
        icon={"plus"}
        onClick={handleToggleCustomDomain}
      />
    </div>
  );
  // Whether the DNS Records panel is ready to render. Sources, in order:
  //   1. dnsRecords — real records from a completed Connect call (both modes)
  //   2. previewedRecords — live preview from /domains/preview (self-hosted only,
  //      derived from the hostname the user is typing)
  // Cloud users still see the panel only after Connect. Self-hosted users
  // see it the moment they type a plausible-looking domain, so they can
  // start applying records before committing the row.
  const recordsToShow = dnsRecords.length > 0 ? dnsRecords : previewedRecords;
  const hasDnsRecords = recordsToShow.length > 0;
  // True when the panel is showing preview (pre-Connect) data only. Used
  // to tweak the explainer text inside the panel.
  const isPreviewOnly = dnsRecords.length === 0 && previewedRecords.length > 0;
  // Only a DUPLICATE blocks submit now. A typed `www.` is fine — the "Include www"
  // toggle is a convenience for claiming both at once, not the sole owner of www.
  const newDomainHasWww =
    newDomainType === "custom" &&
    domainsData.domains.some(
      (d: any) => (d.domain ?? d.hostname) === newDomain.trim().toLowerCase(),
    );

  return (
    <div className="space-y-5">
      {dnsSetup && (
        <div ref={dnsSetupAnchor} className="scroll-mt-6">
          <DnsChallengePanel
            key={`${dnsSetup.domainId}:${dnsSetup.renew ?? false}`}
            {...dnsSetup}
            mode={domainsData.domains.find((row: any) => row.id === dnsSetup.domainId)?.sslDnsMode === "manual" ? "manual" : "automatic"}
            onChanged={() => { invalidateProjectCaches(id); router.refresh(); }}
            onClose={() => setDnsSetup(null)}
          />
        </div>
      )}
      {serviceScope && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t.projectDetail.services.detail.tabs.domains}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{t.projectDetail.services.detail.networking.domainsDescription}</p>
          </div>
          <select aria-label={t.projectDetail.services.detail.networking.filterPort}
            value={portFilter ?? ""} disabled={addRouteSaving || servicesLoading}
            onChange={(event) => {
              const port = Number(event.target.value) || undefined;
              setPortFilter(port);
              const selectedPort = port ?? defaultServiceRoutePort(addRouteService);
              setEditedRouteDraft(addRouteDraft.map(endpoint => ({ ...endpoint, port: String(selectedPort ?? "") })));
            }}
            className="h-9 rounded-xl border border-border/50 bg-card px-3 text-sm text-foreground outline-none focus:border-primary/40">
            <option value="">{t.projectDetail.services.detail.networking.allPorts}</option>
            {scopedService && servicePortTargets(scopedService, baseDomain).filter((target) => target.port && target.protocol === "tcp").map((target) => (
              <option key={target.key} value={target.port!}>{interpolate(t.projectSettings.domains.portLabel, { port: target.label })}</option>
            ))}
          </select>
        </div>
      )}
      {serviceScope && (domainsData.error || servicesData.error) && (
        <p role="alert" className="text-sm text-danger">{domainsData.error || servicesData.error}</p>
      )}
      {serviceScope && !servicesLoading && !servicesData.error && !scopedService && (
        <p role="alert" className="text-sm text-muted-foreground">{t.projectDetail.services.detail.networking.serviceUnavailable}</p>
      )}
      {scopedService && !scopedService.exposed && Boolean(scopedEndpointCount) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/50 bg-muted/20 px-4 py-3">
          <span className="text-sm text-muted-foreground">{t.projectDetail.services.detail.networking.paused}</span>
          <ActionButton label={t.projectDetail.services.detail.networking.enableRouting} icon={"globe"}
            disabled={routeSavingServiceId === scopedService.id}
            onClick={() => void handleServiceRouteUpdate(scopedService.id, { exposed: true })} />
        </div>
      )}
      {/* Routes are live-but-unsynced — first, above the domains it's about. */}
      <RoutingUnsyncedCallout onRetry={retryRouting} retrying={!!routingOperation?.running} />
      {routingOperation && (
        <section
          ref={routingLogRef}
          aria-label="Routing log"
          className="rounded-2xl border border-border/50 bg-card"
        >
          <PrepareStreamContent
            key={routingOperation.id}
            opts={routingOperation.opts}
            inline
            onClose={closeRoutingLog}
            closeDisabled={routingOperation.running}
          />
        </section>
      )}
      {[...verificationLogs].map(([url, log]) => (
        <section key={log.key} aria-label="Routing log" className="rounded-2xl border border-border/50 bg-card">
          <PrepareStreamContent
            opts={log.opts}
            inline
            onClose={() => setVerificationLogs((previous) => {
              const next = new Map(previous);
              next.delete(url);
              return next;
            })}
            closeDisabled={log.running}
            retryDisabled={atCheckLimit || !!routingOperation?.running}
          />
        </section>
      ))}
      {domainsData.isLoading ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {[0, 1].map((i) => (
            <div key={i} className="rounded-2xl border border-border/50 bg-card p-5">
              <div className="h-4 w-32 animate-pulse rounded bg-muted/60" />
              <div className="mt-4 h-5 w-48 animate-pulse rounded bg-muted/50" />
              <div className="mt-4 space-y-2">
                <div className="h-3 w-full animate-pulse rounded bg-muted/40" />
                <div className="h-3 w-2/3 animate-pulse rounded bg-muted/40" />
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {!domainsData.isLoading && showCustomDomainSection ? (
        // Custom Domain setup sits ABOVE the existing list so the form
        // is the first thing the user sees after clicking Add domain —
        // they don't have to scroll past their existing domains to find
        // the input. DNS Records only appears next to the form once the
        // backend returns real records (post-Connect), so there's no
        // placeholder noise before the user has done anything.
        <div className={`grid grid-cols-1 gap-5 ${hasDnsRecords ? "lg:grid-cols-2" : ""}`}>
          <AddDomainCard
            hostname={newDomain}
            onHostnameChange={setNewDomain}
            onSubmit={handleSubmitDomains}
            disabled={isSubmitting || (hasProjectServer && !newDomainPort.trim()) || newDomainHasWww}
            busy={isSubmitting}
            free={newDomainType === "free" ? { suffix: baseDomain, placeholder: projectLabel } : undefined}
            fieldError={newDomainHasWww ? t.projectSettings.domains.add.noWww : undefined}
            description={t.projectSettings.domains.add.description}
            typePicker={(
              <div className="flex items-center gap-2">
                {(["free", "custom"] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={async () => {
                      if (type === "free" && !(await freeNeedsCloud())) return;
                      setNewDomainType(type);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      newDomainType === type
                        ? "bg-primary/10 text-primary ring-1 ring-primary/15"
                        : "bg-muted/40 text-muted-foreground hover:bg-muted/60"
                    }`}
                  >
                    {type === "free" ? t.projectSettings.domains.add.free : t.projectSettings.domains.add.custom}
                  </button>
                ))}
              </div>
            )}
          >
              {hasProjectServer ? (
                <div className="space-y-2">
                  <label className="text-[13px] font-medium text-foreground">{t.projectSettings.domains.add.mapsToPort}</label>
                  <input
                    value={newDomainPort}
                    onChange={(e) => setNewDomainPort(e.target.value)}
                    placeholder={projectRuntimePort || "3000"}
                    inputMode="numeric"
                    className="w-full rounded-xl border border-border bg-background px-4 py-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/40"
                  />
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="text-[13px] font-medium text-foreground">{t.projectSettings.domains.add.servesPath}</label>
                  <input
                    value={newDomainPath}
                    onChange={(e) => setNewDomainPath(e.target.value)}
                    placeholder="/"
                    className="w-full rounded-xl border border-border bg-background px-4 py-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/40"
                  />
                  <p className="text-[12px] text-muted-foreground">{t.projectSettings.domains.add.servesPathHint}</p>
                  <p className="text-[12px] text-warning">{t.projectSettings.domains.add.servesPathRedeploy}</p>
                </div>
              )}

              {newDomainType === "custom" && !useOperatorOrigin && <IngressDestinationNotice serverId={projectData.serverId} />}
              {newDomainType === "custom" && !useOperatorOrigin && (
                <div className="flex items-center justify-between gap-4 rounded-xl border border-border/50 bg-muted/25 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">{t.projectSettings.domains.add.includeWww}</p>
                    <p className="text-[12px] text-muted-foreground">
                      {interpolate(t.projectSettings.domains.add.includeWwwDesc, { domain: newDomain || t.projectSettings.domains.add.includeWwwFallback })}
                    </p>
                  </div>
                  <button type="button"
                    onClick={() => setIncludeWww((value) => !value)}
                    aria-label={t.projectSettings.domains.add.includeWww}
                    disabled={wildcardDomain}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${effectiveIncludeWww ? "bg-primary" : "bg-muted"}`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${effectiveIncludeWww ? "translate-x-6" : "translate-x-1"}`}
                    />
                  </button>
                </div>
              )}

              {newDomainType === "custom" && !externalIngress && (
                <div className="flex items-center justify-between gap-4 rounded-xl border border-border/50 bg-muted/25 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">{t.projectSettings.domains.add.dnsChallenge}</p>
                    <p className="text-[12px] text-muted-foreground">
                      {wildcardDomain
                        ? t.projectSettings.domains.add.dnsChallengeWildcardDesc
                        : t.projectSettings.domains.add.dnsChallengeDesc}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSslChallenge((value) => (value === "dns-01" ? "http-01" : "dns-01"))}
                    aria-label={t.projectSettings.domains.add.dnsChallenge}
                    disabled={wildcardDomain}
                    aria-pressed={effectiveSslChallenge === "dns-01"}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${effectiveSslChallenge === "dns-01" ? "bg-primary" : "bg-muted"}`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${effectiveSslChallenge === "dns-01" ? "translate-x-6" : "translate-x-1"}`}
                    />
                  </button>
                </div>
              )}

              {newDomainType === "custom" && (
                <div className="flex items-center justify-between gap-4 rounded-xl border border-border/50 bg-muted/25 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">{t.projectSettings.domains.add.externalIngress}</p>
                    <p className="text-[12px] text-muted-foreground">
                      {t.projectSettings.domains.add.externalIngressDesc}
                    </p>
                  </div>
                  <Switch checked={externalIngress} ariaLabel={t.projectSettings.domains.add.externalIngress} size="lg"
                    onChange={(checked) => { setExternalIngress(checked); setOperatorOrigin(false); }} />
                </div>
              )}
              {newDomainType === "custom" && supportsOperatorOrigin && externalIngress && (
                <OriginRouteSwitch checked={operatorOrigin} onChange={setOperatorOrigin} />
              )}

          </AddDomainCard>

          {hasDnsRecords ? (
            <SectionCard
              title={t.projectSettings.domains.dns.title}
              description={
                isPreviewOnly
                  ? t.projectSettings.domains.dns.descPreview
                  : t.projectSettings.domains.dns.descApply
              }
              icon={"link"}
              iconTone="orange"
            >
              <div className="space-y-3">
                {recordsToShow.map((record, index) => (
                  <DnsRecordCard
                    key={`${record.type}-${record.host}-${index}`}
                    record={record}
                    onCopy={handleCopy}
                  />
                ))}
              </div>

              <div className="rounded-xl bg-muted/35 px-4 py-3 text-[12px] text-muted-foreground">
                {isPreviewOnly
                  ? t.projectSettings.domains.dns.infoPreview
                  : t.projectSettings.domains.dns.infoApply}
              </div>

              {/* One button per hostname just created. With "Include www" that's
                  two, because each verifies and gets its certificate on its own —
                  and either can succeed while the other is still waiting on DNS. */}
              {pendingVerifyDomains.length > 0 ? (
                <div className="flex flex-wrap justify-end gap-2 pt-1">
                  {pendingVerifyDomains.map((pending) => (
                    <ActionButton
                      key={pending.id}
                      label={
                        verifying.has(pending.id)
                          ? t.projectSettings.domains.dns.verifying
                          : interpolate(t.projectSettings.domains.dns.verify, { hostname: pending.hostname })
                      }
                      icon={verifying.has(pending.id) ? "spinner" : "refresh"}
                      onClick={() => startVerify(pending.id, pending.hostname)}
                      disabled={verifying.has(pending.id) || atCheckLimit}
                    />
                  ))}
                </div>
              ) : null}
            </SectionCard>
          ) : null}
        </div>
      ) : null}

      {!isEditingDomains && !hasDomain && hasProjectLevelRouting && !domainsData.isLoading ? (
        // Cold-start state (no project-level domain attached yet). What we show
        // is driven entirely by the server-computed `access`:
        //   • kind "local" → the localhost endpoint (genuine local run).
        //   • kind "none"  → a server/cloud project with no domain: show "no
        //     domain" rather than a misleading localhost URL.
        //   • kind "custom"/"free" (a verified domain publicEndpoints dropped) →
        //     the real host, not localhost.
        // Gated on hasProjectLevelRouting: a multi-service project routes
        // per-service, so its public domains live on service-scoped rows and
        // render in the per-service section below instead.
        <SectionCard
          title={domainMeta.title}
          description={domainMeta.subtitle}
          icon={"globe"}
          iconTone="primary"
          actions={singleDomainActions}
        >
          {access.kind === "none" ? (
            <InfoRow
              label={t.projectSettings.domains.cold.status}
              value={<StatusPill tone={domainMeta.statusTone}>{domainMeta.statusLabel}</StatusPill>}
            />
          ) : (
            <>
              <ValueBlock label={t.projectSettings.domains.cold.localUrl} value={currentUrl} />
              <InfoRow label={t.projectSettings.domains.cold.type} value={domainMeta.typeLabel} />
              <InfoRow
                label={t.projectSettings.domains.cold.status}
                value={<StatusPill tone={domainMeta.statusTone}>{domainMeta.statusLabel}</StatusPill>}
              />
            </>
          )}
        </SectionCard>
      ) : null}

      {!isEditingDomains && hasDomain && hasProjectLevelRouting ? (
        // Project-level routing (single app / project endpoints): every domain
        // attached to the project, free OR custom, gets a route card. Services
        // projects route per-service and render their own cards below instead —
        // no auto project "primary" domain for them.
        <ProjectDomainRoutes
          tools={renderEdgeControl()}
          toggleSetup={handleToggleCustomDomain}
          setupOpen={showCustomDomainSection}
        >
            {domainSummaries.map((domain) =>
              renderRouteCard(domain, {
                // Per-card Edit → the project's edit-domains mode (Phase 2 will
                // route this to the shared modal). Set-primary only makes sense
                // with >1 project domain.
                onEdit: () => setIsEditingDomains(true),
                onSetPrimary:
                  hasMultipleProjectDomains && !domain.isPrimary
                    ? () => void handleSetPrimaryDomain(domain)
                    : undefined,
              }),
            )}
        </ProjectDomainRoutes>
      ) : null}

      {hasProjectLevelRouting && isEditingDomains ? (
        // Same modal chrome as the per-service "Edit route" modal below, so
        // editing a single-app domain and a compose route look identical. The
        // body reuses PublicEndpointsCard (which renders RoutingSettingsCard),
        // saved once via handleSavePublicEndpoints. Backdrop / Cancel closes.
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
          onClick={handleCancelEditingDomains}
        >
          <div
            className="flex max-h-[calc(100dvh-2rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-border/40 px-5 py-4">
              <div className="min-w-0">
                <h3 className="text-[14px] font-semibold text-foreground">{t.projectSettings.domains.edit.title}</h3>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  {hasProjectServer
                    ? t.projectSettings.domains.edit.descServer
                    : t.projectSettings.domains.edit.descStatic}
                </p>
              </div>
              <button
                type="button"
                onClick={handleCancelEditingDomains}
                disabled={isSavingPublicEndpoints}
                className="inline-flex min-h-9 items-center rounded-xl bg-foreground/[0.06] px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1] disabled:opacity-50"
              >
                {t.projectSettings.domains.edit.cancel}
              </button>
            </div>

            <fieldset className="min-h-0 min-w-0 overflow-y-auto px-5 py-5" disabled={isSavingPublicEndpoints}>
              <PublicEndpointsCard
                projectId={id}
                projectName={projectLabel}
                endpoints={publicEndpoints}
                hasServer={hasProjectServer}
                runtimePort={publicEndpoints[0]?.port || projectRuntimePort}
                onChange={(nextEndpoints) => setPublicEndpoints(nextEndpoints)}
                allowRemoveAll
                allowRedirects
                allowWww
              />
            </fieldset>

            <div className="flex items-center justify-end border-t border-border/40 px-5 py-4">
              <button
                type="button"
                onClick={() => void handleSavePublicEndpoints()}
                disabled={isSavingPublicEndpoints}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-foreground px-4 py-2.5 text-[13px] font-medium text-background transition-colors hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isSavingPublicEndpoints ? (
                  <UiIcon name="spinner" className="size-4 animate-spin" />
                ) : (
                  <UiIcon name="check-circle" className="size-4" />
                )}
                {isSavingPublicEndpoints ? t.projectSettings.domains.edit.saving : t.projectSettings.domains.edit.save}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {!hasProjectLevelRouting && (servicesLoading || (serviceScope ? !!scopedService : services.length > 0)) && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* Migrated/edgeless stacks: routes may be recorded but the server's
                edge (OpenResty on 80/443) isn't set up yet. We probe edge health
                first — show "Edge ready" when OpenResty already owns it, else the
                "Set up edge" action (installs/owns it + applies routes reload-free,
                surfacing the takeover consent if a foreign proxy holds 80/443). */}
            {renderEdgeControl()}
            <ActionButton
              label={showAddRoute ? t.projectSettings.domains.addRoute.cancel : t.projectSettings.domains.actions.addDomain}
              icon={showAddRoute ? "close" : "plus"}
              disabled={addRouteSaving || servicesLoading || !!servicesData.error}
              onClick={() => {
                setAddRouteError(null);
                setShowAddRoute((v) => !v);
              }}
            />
          </div>
          {showAddRoute && (
            <form onSubmit={(event) => { event.preventDefault(); void handleAddRoute(); }} className="mb-4 space-y-3 rounded-xl border border-border/50 bg-muted/20 p-4">
              {!serviceScope && (
                <CustomSelect
                  aria-label={t.projectDetail.services.detail.networking.service}
                  variant="filled"
                  triggerClassName="bg-muted/60 hover:bg-muted"
                  value={addRouteServiceId}
                  disabled={addRouteSaving || servicesLoading}
                  placeholder={t.projectDetail.services.detail.networking.selectService}
                  options={[
                    { value: "", label: t.projectDetail.services.detail.networking.selectService },
                    ...services.map((service) => ({
                      value: service.id,
                      label: service.name,
                      icon: <ServiceIcon service={service} className="size-4 shrink-0" />,
                      description: [
                        service.image,
                        servicePortTargets(service, baseDomain)
                          .filter((target) => target.port)
                          .map((target) => `${target.port}/${target.protocol}`)
                          .join(", "),
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    })),
                  ]}
                  onChange={(value) => {
                    const service = services.find((item) => item.id === value);
                    setChosenServiceId(value);
                    setAddRouteError(null);
                    const port = defaultServiceRoutePort(service);
                    setEditedRouteDraft(addRouteDraft.map(endpoint => ({ ...endpoint, port: String(port ?? "") })));
                  }}
                />
              )}
              <fieldset disabled={addRouteSaving || servicesLoading}>
                <PublicEndpointsCard
                  projectId={id}
                  projectName={projectLabel}
                  endpoints={addRouteDraft}
                  hasServer
                  runtimePort={String(portFilter ?? "")}
                  ports={addRouteService && servicePortTargets(addRouteService, baseDomain)
                    .filter(target => target.protocol === "tcp" && target.port).map(target => target.label)}
                  allowPortEdit={!serviceScope || !portFilter}
                  onChange={endpoints => {
                    setChosenServiceId(addRouteServiceId);
                    setEditedRouteDraft(endpoints);
                  }}
                  hideHeader
                  portInline
                  allowWww
                  allowRedirects
                />
              </fieldset>
              <button type="submit" disabled={addRouteSaving || servicesLoading || !!servicesData.error}
                className="inline-flex items-center gap-1.5 rounded-xl bg-foreground px-4 py-2.5 text-[13px] font-medium text-background hover:bg-foreground/90 disabled:opacity-50">
                {addRouteSaving ? <UiIcon name="spinner" className="size-4 animate-spin" /> : <UiIcon name="plus" className="size-4" />}
                {t.projectSettings.domains.addRoute.submit}
              </button>
              {addRouteError && <p className="text-[12px] text-destructive">{addRouteError}</p>}
            </form>
          )}

          {servicesLoading ? (
            <div className="py-8 text-center text-sm text-muted-foreground">{t.projectSettings.domains.addRoute.loading}</div>
          ) : visibleServiceRoutes.length === 0 && visibleOrphanRoutes.length === 0 && !showAddRoute ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {t.projectSettings.domains.addRoute.emptyPrefix}<span className="font-medium text-foreground">{t.projectSettings.domains.addRoute.emptyAction}</span>{t.projectSettings.domains.addRoute.emptySuffix}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {visibleServiceRoutes.map(({ summary }) =>
                renderRouteCard(summary, {
                  onEdit: () => setEditingRouteTarget(summary),
                  // Choosing a canonical domain only makes sense with >1 route.
                  onSetPrimary:
                    totalRouteCards > 1 && summary.domainId && !summary.isPrimary
                      ? () => void handleSetPrimaryServiceDomain(summary)
                      : undefined,
                }),
              )}
              {/* Domains with no exposed service behind them (the control plane's
                  own hostname, a domain whose service was removed). No service to
                  edit, so no Edit route action — but verify / recheck SSL / renew /
                  delete all still apply, which is the point of listing them. */}
              {visibleOrphanRoutes.map((summary) =>
                renderRouteCard(summary, {
                  onSetPrimary:
                    totalRouteCards > 1 && summary.domainId && !summary.isPrimary
                      ? () => void handleSetPrimaryServiceDomain(summary)
                      : undefined,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {editingRouteService && editingRouteTarget && routeDraft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
          onClick={() => !routeSaving && setEditingRouteTarget(null)}
        >
          <div
            className="flex max-h-[calc(100dvh-2rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-border/40 px-5 py-4">
              <div className="min-w-0">
                <h3 className="text-[14px] font-semibold text-foreground">{t.projectSettings.domains.editRoute.title}</h3>
                <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
                  {editingRouteService.name}
                  {` · ${editingRouteTarget.hostname}`}
                </p>
              </div>
              <button
                type="button"
                disabled={routeSaving}
                onClick={() => setEditingRouteTarget(null)}
                className="inline-flex min-h-9 items-center rounded-xl bg-foreground/[0.06] px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
              >
                {t.projectSettings.domains.editRoute.close}
              </button>
            </div>

            <div className="min-h-0 overflow-y-auto px-5 py-5">
              <fieldset className="min-w-0" disabled={routeSaving}>
                <PublicEndpointsCard
                  projectId={id}
                  projectName={projectLabel}
                  endpoints={routeDraft}
                  hasServer
                  runtimePort={routeDraft.find((route) => !route.redirectTo)?.port || editingRouteService.exposedPort || ""}
                  ports={servicePortTargets(editingRouteService, baseDomain).filter((target) => target.port && target.protocol === "tcp").map((target) => String(target.port))}
                  onChange={setRouteDraft}
                  allowWww
                  allowRedirects
                  redirectTargets={[
                    ...domainSummaries.filter((domain) => !domain.redirectTo).map((domain) => domain.hostname),
                    ...services.flatMap((service) => configuredServiceEndpoints(service).filter((route) => !route.redirectTo).map((route) => resolvePublicEndpointHostname(route, baseDomain))),
                  ].filter((host) => !originalRouteDraft.current.configured.some((route) => resolvePublicEndpointHostname(route, baseDomain) === host))}
                  portInline
                  hideHeader
                  saveMode="change"
                />
              </fieldset>
              {!editingRouteService.enabled && (
                <p className="mt-3 text-xs text-warning">
                  {t.projectSettings.domains.editRoute.disabledWarning}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end border-t border-border/40 px-5 py-4">
              <button
                type="button"
                onClick={handleSaveRoute}
                disabled={!routeDirty || routeSaving}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-primary px-4 text-[12px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {routeSaving && <UiIcon name="spinner" className="size-3.5 animate-spin" />}
                {t.projectSettings.domains.editRoute.save}
              </button>
            </div>
          </div>
        </div>
      )}

      {certUploadDomain && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
          onClick={() => !isUploadingCert && setCertUploadDomain(null)}
        >
          <div
            className="w-full max-w-2xl overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-border/40 px-5 py-4">
              <div className="min-w-0">
                <h3 className="text-[14px] font-semibold text-foreground">{t.projectSettings.domains.certUpload.title}</h3>
                <p className="mt-0.5 truncate text-[12px] text-muted-foreground">{certUploadDomain.hostname}</p>
              </div>
              <button
                type="button"
                onClick={() => setCertUploadDomain(null)}
                disabled={isUploadingCert}
                className="inline-flex min-h-9 items-center rounded-xl bg-foreground/[0.06] px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1] disabled:opacity-50"
              >
                {t.projectSettings.domains.certUpload.close}
              </button>
            </div>

            <div className="space-y-4 px-5 py-5">
              <p className="text-[12px] text-muted-foreground">{t.projectSettings.domains.certUpload.desc}</p>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-foreground">{t.projectSettings.domains.certUpload.certLabel}</label>
                <textarea
                  value={certPem}
                  onChange={(event) => setCertPem(event.target.value)}
                  placeholder={t.projectSettings.domains.certUpload.certPlaceholder}
                  spellCheck={false}
                  rows={6}
                  className="w-full resize-y rounded-xl border border-border/60 bg-background px-3 py-2 font-mono text-[12px] text-foreground outline-none focus:border-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-foreground">{t.projectSettings.domains.certUpload.keyLabel}</label>
                <textarea
                  value={keyPem}
                  onChange={(event) => setKeyPem(event.target.value)}
                  placeholder={t.projectSettings.domains.certUpload.keyPlaceholder}
                  spellCheck={false}
                  rows={6}
                  className="w-full resize-y rounded-xl border border-border/60 bg-background px-3 py-2 font-mono text-[12px] text-foreground outline-none focus:border-primary"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleUploadCert()}
                  disabled={isUploadingCert || !certPem.trim() || !keyPem.trim()}
                  className="inline-flex min-h-9 items-center gap-2 rounded-xl bg-primary px-4 text-[12px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  {isUploadingCert && <UiIcon name="spinner" className="size-4 animate-spin" />}
                  {isUploadingCert ? t.projectSettings.domains.certUpload.submitting : t.projectSettings.domains.certUpload.submit}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {removeTarget && (
        <RemoveRouteModal hostname={removeTarget.hostname} removing={removing} onClose={() => setRemoveTarget(null)} onConfirm={confirmRemoveRoute} />
      )}
    </div>
  );
};

function RemoveRouteModal({ hostname, removing, onClose, onConfirm, description, confirmLabel, disabled, prerequisite }: {
  prerequisite?: boolean;
  description?: string;
  confirmLabel?: string;
  disabled?: boolean;
  hostname: string;
  removing: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
      onClick={() => !removing && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.projectSettings.domains.removeRoute.title}
        className="w-full max-w-md overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 pt-5">
          <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-danger-bg text-danger">
            <UiIcon name="trash" className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-foreground">{t.projectSettings.domains.removeRoute.title}</h3>
            <p className="mt-0.5 break-all text-[12px] text-muted-foreground">{hostname}</p>
          </div>
        </div>
        <p className="px-5 pt-3 text-[12px] leading-relaxed text-muted-foreground">
          {description ?? t.projectSettings.domains.removeRoute.description}
        </p>
        <div className="mt-5 flex justify-end gap-2 border-t border-border/40 px-5 py-4">
          <button
            type="button"
            onClick={() => onClose()}
            disabled={removing}
            className="inline-flex min-h-9 items-center rounded-xl bg-foreground/[0.06] px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1] disabled:opacity-50"
          >
            {t.projectSettings.domains.edit.cancel}
          </button>
          <button
            type="button"
            onClick={() => void onConfirm()}
            disabled={removing || disabled}
            className={`inline-flex min-h-9 items-center gap-2 rounded-xl px-4 text-[12px] font-medium transition-colors disabled:opacity-50 ${
              prerequisite ? "bg-primary text-primary-foreground hover:bg-primary/90" : "bg-danger-solid text-white hover:bg-danger-solid/90"
            }`}
          >
            {removing && <UiIcon name="spinner" className="size-4 animate-spin" />}
            {removing ? t.projectSettings.domains.removeRoute.removing : confirmLabel ?? t.projectSettings.domains.removeRoute.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-[13px] text-muted-foreground">{label}</span>
      <div className="text-end">
        {typeof value === "string" ? (
          <span className="text-[13px] font-medium text-foreground">{value}</span>
        ) : (
          value
        )}
      </div>
    </div>
  );
}

function ValueBlock({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border/50 bg-muted/25 px-4 py-3">
      <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground/70">
        {label}
      </div>
      <div className="mt-2 break-all text-[14px] font-semibold text-foreground">{value}</div>
    </div>
  );
}

function StatusPill({
  tone,
  children,
}: {
  tone: "success" | "warning" | "danger" | "neutral";
  children: React.ReactNode;
}) {
  const styles = {
    success: "bg-success-bg text-success",
    warning: "bg-warning-bg text-warning",
    danger: "bg-danger-bg text-danger",
    neutral: "bg-muted/60 text-muted-foreground",
  }[tone];

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold ${styles}`}
    >
      {tone === "success" ? <UiIcon name="check-circle" className="size-3" /> : null}
      {tone === "warning" || tone === "danger" ? <UiIcon name="shield-alert" className="size-3" /> : null}
      {children}
    </span>
  );
}

/** Container port from the first compose `ports` mapping: "8080:80" → "80",
 *  "80" → "80", "80/tcp" → "80". Mirrors RoutingSettingsCard's portOptions so
 *  the edit-route field pre-fills the same value the datalist suggests. */
/**
 * A status pill that becomes a BUTTON when there's a reason behind it.
 *
 * A red "Error" / amber "Pending" pill used to be a dead end: the server already
 * knew the cause (certbot's mapped DNS/firewall/proxy diagnosis, persisted on the
 * row) but the UI rendered the label and dropped it. A healthy pill stays plain
 * text, so "this pill is clickable" reliably means "there's an explanation here".
 */
function DiagnosablePill({
  tone,
  label,
  diagnosis,
  open,
  onToggle,
  t,
}: {
  tone: DomainTone;
  label: string;
  diagnosis?: DomainDiagnosis;
  open: boolean;
  onToggle: () => void;
  t: Dictionary;
}) {
  if (!diagnosis) return <StatusPill tone={tone}>{label}</StatusPill>;
  const hint = t.projectSettings.domains.diagnosis.pillHint;
  return (
    <button
      type="button"
      onClick={onToggle}
      title={hint}
      aria-label={`${label} — ${hint}`}
      aria-expanded={open}
      className="inline-flex items-center gap-1 rounded-full transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <StatusPill tone={tone}>{label}</StatusPill>
      <UiIcon name="info" className="size-3.5 text-muted-foreground" />
    </button>
  );
}

function DomainOverviewCard({
  domain,
  originControl,
  responseRoutes,
  dnsControls,
  protectionControl,
  actions,
  activity,
  menuActions: extraActions = [],
  sslActionBusy = false,
  sslActionLabel,
  onVerify,
  verifyLabel,
  onRetryRouting,
  onRetryDiagnosis,
  retryBusy = false,
  verifying = false,
  verificationLimited = false,
  verifyHint,
  loadRecords,
  onCopy,
  autoOpenRecords = false,
  portHint,
  outputHint,
  ingressSettings,
}: {
  domain: Pick<DomainSummaryItem, "id" | "title" | "hostname" | "liveUrl"> & Partial<DomainSummaryItem>;
  dnsControls?: React.ReactNode;
  originControl?: React.ReactNode;
  responseRoutes?: React.ReactNode;
  protectionControl?: React.ReactNode;
  /** Secondary actions (edit, renew, …) collapsed into a ⋯ menu. Visit is a
   *  plain icon; Verify is a direct inline button below, not a menu item. */
  actions?: {
    onEdit?: () => void;
    onSetPrimary?: () => void;
    isSettingPrimary?: boolean;
    onRemove?: () => void;
    disabled?: boolean;
    removeDisabled?: boolean;
  };
  activity?: (retry: React.ReactNode) => React.ReactNode;
  menuActions?: MenuAction[];
  /** An SSL action (renew / recheck) is running for this row. The action lives in
   *  the ⋯ menu, which closes on click, so the feedback has to surface here. */
  sslActionBusy?: boolean;
  /** Label for the in-flight SSL action ("Renewing…" / "Rechecking…"). */
  sslActionLabel?: string;
  onVerify?: () => void;
  verifyLabel?: string;
  onRetryRouting?: () => void;
  onRetryDiagnosis?: () => void;
  retryBusy?: boolean;
  verifying?: boolean;
  verificationLimited?: boolean;
  /** Message naming the DNS record that still isn't resolving after a fail. */
  verifyHint?: string | null;
  /** Lazy-fetch the DNS records for this row (pending custom domains only). */
  loadRecords?: () => Promise<DomainDnsRecord[]>;
  onCopy?: (text: string) => void | Promise<void>;
  /** Open the records section immediately (used right after a failed verify). */
  autoOpenRecords?: boolean;
  /** Live port-reachability advisory, including container-only listeners. */
  portHint?: PortHint | null;
  /** Live static-output advisory — which of the three static-404 shapes this is. */
  outputHint?: OutputHint | null;
  ingressSettings?: { serverId: string; onChanged: () => void };
}) {
  const { t, locale } = useI18n();
  const d = t.projectSettings.domains;
  const menuActions: MenuAction[] = [];
  if (actions?.onEdit) menuActions.push({
    id: "edit", label: d.menu.editRoute, icon: <UiIcon name="edit" className="size-4" />,
    onClick: actions.onEdit, disabled: actions.disabled,
  });
  if (actions?.onSetPrimary && !domain.hostname.startsWith("*.")) menuActions.push({
    id: "set-primary", label: actions.isSettingPrimary ? d.menu.settingPrimary : d.menu.setPrimary,
    icon: <UiIcon name="star" className={actions.isSettingPrimary ? "size-4 animate-pulse" : "size-4"} />,
    onClick: actions.onSetPrimary, disabled: actions.disabled || actions.isSettingPrimary,
  });
  menuActions.push(...extraActions);
  if (actions?.onRemove) menuActions.push({
    id: "delete", label: d.removeRoute.confirm, icon: <UiIcon name="trash" className="size-4" />,
    variant: "danger", onClick: actions.onRemove, disabled: actions.removeDisabled ?? actions.disabled,
  });
  const canVerify = domain.needsVerify && !!domain.domainId && !!onVerify;
  const canRetryRouting = !domain.domainId && !!onRetryRouting;
  const retryAction = canRetryRouting ? (
    <button
      type="button"
      onClick={onRetryRouting}
      disabled={retryBusy}
      className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[13px] font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
    >
      <UiIcon name="refresh" className="size-3.5" />
      {t.projects.routingRetry.retry}
    </button>
  ) : null;
  const showDiagnosisAction = !!onRetryDiagnosis && !canRetryRouting
    && !(canVerify && domain.diagnosis?.retryAction === "verify");
  const [diagnosisOpen, setDiagnosisOpen] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [records, setRecords] = useState<DomainDnsRecord[] | null>(null);
  const [recordsLoading, setRecordsLoading] = useState(false);
  /**
   * The fetch FAILED, as opposed to succeeding with nothing to add.
   *
   * `catch { setRecords([]) }` collapsed those two into one, and the empty state
   * reads "No records to add for this domain." — so a 404/500/offline told the
   * operator their DNS was already fine while the panel had simply failed to
   * load. That is the worst possible lie for this particular panel: its whole job
   * is to say what to go and add.
   */
  const [recordsError, setRecordsError] = useState(false);

  const openRecords = useCallback(async () => {
    setRecordsOpen(true);
    if (records !== null || !loadRecords) return;
    setRecordsLoading(true);
    setRecordsError(false);
    try {
      setRecords(await loadRecords());
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DomainSettings");
      setRecordsError(true);
    } finally {
      setRecordsLoading(false);
    }
  }, [records, loadRecords]);

  // A just-failed verify opens the records so the fix is right there.
  //
  // Gated on `!recordsError` because making the failure non-terminal reopened a
  // loop the old `setRecords([])` had closed by accident: `openRecords` is
  // memoised on `[records, loadRecords]`, `loadRecords` is a fresh arrow on every
  // parent render, and this card isn't memoised — so every keystroke in the
  // Domains editor re-ran this effect, and with `records` still null the guard
  // inside `openRecords` no longer stopped it. That fired one failing request per
  // keystroke. A failure now auto-opens exactly once; the explicit Retry below is
  // the way back.
  useEffect(() => {
    if (autoOpenRecords && !recordsError) void openRecords();
  }, [autoOpenRecords, recordsError, openRecords]);

  return (
    <div className="rounded-2xl border border-border/50 bg-card">
      <div className="flex items-start justify-between gap-2 border-b border-border/40 px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-[15px] font-semibold text-foreground">{domain.title}</h3>
            {domain.isPrimary ? (
              <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-semibold text-primary">
                {d.overview.primary}
              </span>
            ) : null}
          </div>
          {domain.typeLabel && <p className="mt-1 text-[12px] text-muted-foreground">{domain.typeLabel}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {protectionControl}
          {domain.liveUrl && !domain.hostname.startsWith("*.") ? (
            <a
              href={domain.liveUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={d.overview.visit}
              aria-label={d.overview.visit}
              className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <UiIcon name="arrow-up-right" className="size-4" />
            </a>
          ) : null}
          {ingressSettings && domain.domainId ? (
            <DomainIngressMenu
              domainId={domain.domainId}
              hostname={domain.hostname}
              serverId={ingressSettings.serverId}
              onChanged={ingressSettings.onChanged}
              actions={menuActions}
              triggerLabel={`${t.projectDetail.services.detail.networking.manage} ${domain.hostname}`}
            />
          ) : menuActions.length > 0 ? (
            <DropdownMenu
              actions={menuActions}
              align="right"
              triggerLabel={`${t.projectDetail.services.detail.networking.manage} ${domain.hostname}`}
            />
          ) : null}
        </div>
      </div>

      <div className="space-y-4 px-5 py-4">
        <div className="break-all text-[15px] font-semibold text-foreground">{domain.hostname}</div>
        {originControl}
        {/* A redirecting host serves no content, so "mapped to port 3000" would be
            a lie — name the destination instead. It still shows its own status +
            SSL rows below, because it still verifies and holds its own cert. */}
        {domain.redirectTo ? (
          <InfoRow
            label={d.overview.redirect}
            value={interpolate(d.overview.redirectValue, {
              hostname: domain.redirectTo,
              status: String(domain.redirectStatus ?? 301),
            })}
          />
        ) : domain.mappedLabel ? (
          <InfoRow label={d.overview.mappedTo} value={domain.mappedLabel} />
        ) : null}
        {domain.status && <InfoRow
          label={d.overview.status}
          value={
            <DiagnosablePill
              tone={domain.status.tone}
              label={domain.status.label}
              diagnosis={domain.diagnosis}
              open={diagnosisOpen}
              onToggle={() => setDiagnosisOpen((v) => !v)}
              t={t}
            />
          }
        />}
        {domain.ssl && <InfoRow
          label={d.overview.ssl}
          value={
            <DiagnosablePill
              tone={domain.ssl.tone}
              label={domain.ssl.label}
              diagnosis={domain.diagnosis}
              open={diagnosisOpen}
              onToggle={() => setDiagnosisOpen((v) => !v)}
              t={t}
            />
          }
        />}
        {/* SSL action feedback. The renew/recheck triggers live in the ⋯ menu,
            which unmounts the moment it's clicked — so without this the operator
            gets no signal for the seconds the request takes. Sits next to the SSL
            pill it's acting on; the completion toast still fires as before. */}
        {sslActionBusy ? (
          <div className="flex items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 px-3 py-2.5 text-[12px] text-foreground">
            <UiIcon name="spinner" className="size-3.5 shrink-0 animate-spin text-primary" />
            <span>{sslActionLabel}</span>
          </div>
        ) : null}
        {/* The actual reason, in place. Inline rather than a separate dialog so it
            sits next to the pill that has the problem and stays open while the
            operator fixes DNS and re-checks. */}
        {diagnosisOpen && domain.diagnosis ? (
          <div
            className="rounded-xl border border-border/60 bg-muted/30 p-3"
            role="region"
            aria-label={`${d.diagnosis.title}: ${domain.hostname}`}
          >
            <p className="text-[12px] font-semibold text-foreground">{d.diagnosis.title}</p>
            <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-muted-foreground">
              {localizeDiagnosisMessage(domain.diagnosis.message?.trim(), t.issues?.messages) || d.diagnosis.reasons[domain.diagnosis.reason]}
            </p>
            {domain.diagnosis.message && domain.diagnosis.reason !== "verification" ? (
              <p className="mt-2 text-[12px] leading-relaxed text-muted-foreground">
                {d.diagnosis.reasons[domain.diagnosis.reason]}
              </p>
            ) : null}
            {domain.diagnosis.lastCheckedAt ? (
              <p className="mt-2 text-[11px] text-muted-foreground">
                {d.diagnosis.lastChecked}{" "}
                <time dateTime={domain.diagnosis.lastCheckedAt}>
                  {new Date(domain.diagnosis.lastCheckedAt).toLocaleString(locale)}
                </time>
              </p>
            ) : null}
            {domain.diagnosis.nextRetryAt ? (
              <p className="mt-2 text-[12px] text-muted-foreground">
                {d.diagnosis.nextCheck}{" "}
                <time dateTime={domain.diagnosis.nextRetryAt}>
                  {new Date(domain.diagnosis.nextRetryAt).toLocaleString(locale)}
                </time>
                <span className="mt-1 block text-[11px]">{d.diagnosis.scheduleHint}</span>
              </p>
            ) : domain.diagnosis.automaticRetry === "disabled" ? (
              <p className="mt-2 text-[12px] text-muted-foreground">
                {d.diagnosis.automaticDisabled}
              </p>
            ) : domain.diagnosis.automaticRetry === "unavailable" ? (
              <p className="mt-2 text-[12px] text-muted-foreground">
                {d.diagnosis.scheduleUnavailable}
              </p>
            ) : null}
            {domain.diagnosis.attempts > 0 ? (
              <p className="mt-2 text-[11px] text-muted-foreground/80">
                {interpolate(d.diagnosis.attempts, {
                  count: String(domain.diagnosis.attempts),
                })}
              </p>
            ) : null}
            {showDiagnosisAction ? (
              <button
                type="button"
                onClick={onRetryDiagnosis}
                disabled={retryBusy || (verificationLimited && domain.diagnosis.retryAction !== "retry_routing")}
                className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[13px] font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                {retryBusy ? (
                  <UiIcon name="spinner" className="size-3.5 animate-spin" />
                ) : (
                  <UiIcon name="refresh" className="size-3.5" />
                )}
                {retryBusy
                  ? d.diagnosis.checking
                  : domain.diagnosis.retryAction === "verify_ssl"
                    ? d.menu.recheckSsl
                    : d.diagnosis.retryNow}
              </button>
            ) : null}
          </div>
        ) : null}

        {portHint ? (
          <div className="flex items-start gap-2 rounded-xl border border-warning-border bg-warning-bg/40 px-3 py-2.5 text-[12px] text-warning">
            <UiIcon name="warning" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {portHint.serviceName
                ? interpolate(
                    portHint.loopbackOnly
                      ? t.importProject.deploymentProcessing.portAdvisory.loopbackBodyService
                      : d.portHint.bodyService,
                    { service: portHint.serviceName, port: String(portHint.port) },
                  )
                : interpolate(
                    portHint.loopbackOnly
                      ? t.importProject.deploymentProcessing.portAdvisory.loopbackBody
                      : d.portHint.body,
                    { port: String(portHint.port) },
                  )}
              {portHint.loopbackOnly &&
                ` ${t.importProject.deploymentProcessing.portAdvisory.loopbackHelp}`}
            </span>
          </div>
        ) : null}

        {outputHint ? (
          <div className="flex items-start gap-2 rounded-xl border border-warning-border bg-warning-bg/40 px-3 py-2.5 text-[12px] text-warning">
            <UiIcon name="warning" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {outputHint.kind === "notServed"
                ? interpolate(d.outputHint.notServed, {
                    path: outputHint.path,
                    status: String(outputHint.status ?? ""),
                  })
                : outputHint.kind === "noIndex"
                  ? interpolate(d.outputHint.noIndex, { path: outputHint.path })
                  : interpolate(d.outputHint.body, { path: outputHint.path })}
            </span>
          </div>
        ) : null}

        {activity ? activity(retryAction) : retryAction}

        {canVerify || dnsControls ? (
          <div className="space-y-3 border-t border-border/40 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {canVerify && <button
                type="button"
                onClick={onVerify}
                disabled={verifying || retryBusy || verificationLimited}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[13px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {verifying ? <UiIcon name="spinner" className="size-3.5 animate-spin" /> : <UiIcon name="refresh" className="size-3.5" />}
                {verifying ? d.menu.verifying : verifyLabel ?? d.menu.verify}
              </button>}
              {loadRecords || dnsControls ? (
                <button
                  type="button"
                  aria-expanded={recordsOpen}
                  onClick={() => (recordsOpen ? setRecordsOpen(false) : void openRecords())}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-3.5 text-[13px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
                >
                  <UiIcon name="link" className="size-3.5" />
                  {d.records.toggle}
                  <UiIcon name="chevron-down" className={`size-3.5 transition-transform ${recordsOpen ? "rotate-180" : ""}`} />
                </button>
              ) : null}
            </div>

            {verifyHint ? <p className="text-[12px] text-warning">{verifyHint}</p> : null}

            {recordsOpen && (dnsControls ?? (
              <div className="space-y-2">
                {domain.domainId ? (
                  <AutoDnsPanel
                    plan={() => domainsApi.dnsPlan(domain.domainId!).then((r) => r.data)}
                    apply={(plan) =>
                      domainsApi.dnsApply(domain.domainId!, plan.planId).then((r) => r.data)
                    }
                    reloadKey={domain.domainId}
                  />
                ) : null}
                <p className="text-[12px] text-muted-foreground">{d.records.hint}</p>
                {recordsLoading ? (
                  <div className="flex items-center gap-2 py-2 text-[12px] text-muted-foreground">
                    <UiIcon name="spinner" className="size-3.5 animate-spin" /> {d.records.loading}
                  </div>
                ) : recordsError ? (
                  <div className="flex flex-wrap items-center gap-2 py-2 text-[12px] text-warning">
                    <span>{d.records.failed}</span>
                    <button
                      type="button"
                      onClick={() => {
                        // Clears the error so the guard above lets one more attempt
                        // through; `records` is already null on the failure path.
                        setRecordsError(false);
                        void openRecords();
                      }}
                      className="font-medium underline underline-offset-2 hover:no-underline"
                    >
                      {d.records.retry}
                    </button>
                  </div>
                ) : records && records.length > 0 ? (
                  records.map((record, i) => (
                    <DnsRecordCard
                      key={`${record.type}-${record.host}-${i}`}
                      record={record}
                      onCopy={onCopy}
                    />
                  ))
                ) : (
                  <p className="py-2 text-[12px] text-muted-foreground">{d.records.none}</p>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </div>
      {responseRoutes}
    </div>
  );
}
