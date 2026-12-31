/**
 * Domain service - custom domains, DNS verification, SSL certificates.
 *
 * Cloud mode  → CNAME (target from Oblien) + TXT (verification hash)
 * Self-hosted → A and optional AAAA records for the serving edge
 *
 * verifyDomain checks DNS and, on success, kicks off SSL provisioning
 * + promotes the domain to primary if no other custom primary exists.
 * The SSL provisioner (nginx.ts) reads the existing HTTP-only route
 * config off disk and re-registers it with TLS once the cert lands,
 * so no route registration is needed here — the existing infra is
 * reused. SSL provisioning runs in the background; the verify response
 * stays fast and a failed cert (rate-limit, ACME outage) shows up
 * in the SSL status pill on the next read.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, runOutsideAdvisoryLock, normalizeRoutingFields, type Domain, type Project, type Server } from "@repo/db";
import {
  AppError,
  NotFoundError,
  ConflictError,
  ValidationError,
  safeErrorMessage,
  normalizeCustomHostname,
  projectDomainCapabilities,
  hasRouteProtection,
  ipAddressVersion,
  isValidCustomHostname,
  isWildcardHostname,
  wwwSiblingHostname,
  SYSTEM,
  DOMAIN_VERIFY_GRACE_MS,
} from "@repo/core";
import { assertResourceInOrg, isControlPlaneProject } from "../../lib/resource-access";
import { authorization } from "../../lib/authorization";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { platform } from "../../lib/platform-config";
import { buildBackgroundContext } from "../../lib/background-context";
import { trackBackgroundWork } from "../../lib/background-work";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import {
  manageDomainSsl,
  installDomainCert,
  provisionDomainCertForVerify,
  verifyExistingCert,
  tlsIssuedElsewhere,
  needsDomainSslCheck,
} from "../../lib/domain-ssl";
import { getRoutingBaseDomain, resolveServiceRouteEndpoints } from "../../lib/routing-domains";
import { resolveRecords } from "../../lib/dns-resolver";
import { inspectCloudProjectHostname } from "../../lib/cloud-route.service";
import { withDomainVerification } from "./domain-verification-lock";
import { checkCloudDomainDns } from "../../lib/cloud-domain-dns";
import { cloudBillingOwner, requireCloudWorkspace, workspaceForServer } from "../../lib/cloud-workspace-scope";
import { getNamespaceClient } from "../../lib/openship-cloud";
import type { DeploymentMeta } from "../../lib/deployment-runtime";
import {
  assertServerWorkspaceMatchesDeployment,
  localServerAddress,
  requireOrgServer,
  resolveInstancePublicIp,
  isLoopbackHost,
} from "../../lib/server-target";
import { withoutOriginRouteWarning } from "../../lib/route-warnings";
import { reconcileProjectRoutes } from "../../lib/route-apply.service";
import { isManagedEdgeWarningForHostname, releaseManagedHostnames } from "../../lib/managed-edge-proxy";
import { generateToken } from "../../lib/domain-token";
import { isPrivateIp } from "../../lib/ssrf-guard";
import { routableWithoutOwnership } from "../../lib/domain-claims";
import { untrackedSiteFor } from "../../lib/edge-orphans.service";
import { withLiveProjectRuntimeMutation } from "../../lib/project-runtime-lock";
import type { UntrackedEdgeSite } from "@repo/core";
import { isCloudManagedHostname, publicEndpointHostname, resolveServicePublicEndpoints } from "../../lib/public-endpoints";
import { diagnoseServerConnection } from "../../lib/server-execution";
import { sshManager } from "../../lib/ssh-manager";
import {
  resolveServerIdForProject,
  withCertStoreExecutor,
  withServerHostExecutor,
} from "../../lib/edge-host-executor";
import {
  assertRedirectTargets,
  normalizeRedirect,
} from "../../lib/domain-redirect";
import type { DomainVerification, TAddDomainBody } from "@repo/contracts";
import { certbotLineageDirs, edgeProxy, readEdgeFile, validateCertFor } from "@repo/adapters";
import type { AdoptedCert, CloudInfraProvider, ManualCert } from "@repo/adapters";
// Concrete modules, not the `../dns` barrel: importing a barrel that reaches a
// routes file mounts the HTTP route table as a side effect of importing a service.
import {
  planRecords,
  applyReviewedRecords,
  releaseRecords,
  type DnsPlanResult,
  type DnsProvisionResult,
} from "../dns/dns-credential.service";
import type { DnsRecordInput } from "../dns/types";
import { normalizeName, zoneCandidates } from "../dns/names";
import { assertServerExecutionTarget } from "../system/server-access";
import { withDomainDiagnostics } from "./domain-diagnostics";
import { readDeployMeta, resolveProjectLiveDeployTarget } from "../projects/project-deploy-target";
import { resolveDomainEdgeIpv6 } from "./domain-edge-ipv6";

// ─── List ────────────────────────────────────────────────────────────────────

export async function listDomains(ctx: RequestContext, projectId: string) {
  const project = await repos.project.findById(projectId);
  assertResourceInOrg(project, "Project", ctx.organizationId, projectId);
  return withDomainDiagnostics(project, await repos.domain.listByProject(projectId));
}

/**
 * Read ONE domain's live verify + SSL state. The recovery read for any flow that
 * lost its result mid-run — a verify whose SSE stream dropped before the terminal
 * event still finished server-side, and this is how the UI learns that instead of
 * telling the operator to go and look.
 */
export async function getDomain(ctx: RequestContext, domainId: string) {
  const { domain, project } = await getDomainWithAuth(domainId, ctx.organizationId);
  return (await withDomainDiagnostics(project, [domain]))[0]!;
}

// ─── Set primary ───────────────────────────────────────────────────────────────

/**
 * Make a domain the project's primary. Primary is the project's canonical
 * hostname — what analytics and the dashboard's project
 * link resolve to (getPrimaryByProject). setPrimary unsets any prior primary
 * for the project and marks this one, so exactly one row stays primary.
 * Survives redeploys: per-service route registration preserves an existing
 * isPrimary (routing-domains), and project-route sync only touches
 * project-level (serviceId-null) rows.
 */
export async function setPrimaryDomain(ctx: RequestContext, domainId: string) {
  const domain = await repos.domain.findById(domainId);
  if (!domain) throw new NotFoundError("Domain", domainId);
  if (!domain.projectId) throw new NotFoundError("Domain", domainId); // primary is a project-domain concept
  const project = await repos.project.findById(domain.projectId);
  assertResourceInOrg(project, "Project", ctx.organizationId, domain.projectId);
  if (isWildcardHostname(domain.hostname)) throw new ValidationError("Choose a concrete hostname as the primary domain. A wildcard cannot be opened as a site URL.");
  await repos.domain.setPrimary(domain.projectId, domainId);
  return { ...domain, isPrimary: true };
}

// ─── Add ─────────────────────────────────────────────────────────────────────

/**
 * Stated rather than inferred, because `addDomain` returns from two places (the
 * interrupted-connect resave path and the normal path) and the optional keys
 * differ between them. Left to inference, adding a key to one branch silently
 * changes what callers can read off the other — which is how `preexistingEdgeSite`
 * stopped resolving in the controller the moment an unrelated field was added.
 */
export interface AddDomainResult {
  domain: Domain;
  records: { mode: "cloud" | "selfhosted" | "external"; records: DnsRecord[] };
  /** The `www.` sibling, when `includeWww` asked for one and it was created. */
  www?: { id: string; hostname: string };
  /** Why the `www.` sibling could not be created. */
  wwwError?: string;
  /** Present only when the edge was ALREADY serving this hostname untracked. */
  preexistingEdgeSite?: UntrackedEdgeSite;
}

/** Retry emits one route failure per line. Deploy groups host failures in a
 * separate advisory from TLS, health and other warnings. Keep unknown formats. */
async function clearOriginRouteWarning(project: Project, hostname: string) {
  const deployment = await findActiveDeployment(project);
  const meta = deployment?.meta as { deployWarning?: string; edgeUnsynced?: boolean } | null;
  const warning = meta?.deployWarning;
  if (!deployment || !meta?.edgeUnsynced || typeof warning !== "string") return;

  const remaining = withoutOriginRouteWarning(warning, hostname);
  if (remaining !== warning) {
    await repos.deployment.clearRoutingWarning(deployment.id, warning, remaining);
  }
}

export async function addDomain(ctx: RequestContext, data: TAddDomainBody): Promise<AddDomainResult> {
  const project = await repos.project.findById(data.projectId);
  assertResourceInOrg(project, "Project", ctx.organizationId, data.projectId);
  if (data.operatorManagedOrigin === undefined && !data.externalIngress) return saveDomain(ctx, project, data);

  // Serialize handoffs with Retry, teardown and live endpoint edits.
  const result = await withLiveProjectRuntimeMutation(project.id, async (live) => {
    assertResourceInOrg(live, "Project", ctx.organizationId, data.projectId);
    return saveDomain(ctx, live, data);
  });
  if (!result) throw new NotFoundError("Project", project.id);
  return result;
}

async function saveDomain(
  ctx: RequestContext,
  project: Project,
  data: TAddDomainBody,
  opts: {
    /**
     * Hostnames the caller has ALREADY established this project owns, unioned
     * into the redirect-target set.
     *
     * For `addWwwSibling`, which creates `www.<apex>` redirecting to the apex it
     * has just created/confirmed in the same call. Reading the apex back out of
     * the DB to prove ownership we already hold would make the sibling's redirect
     * depend on read-after-write visibility — and drop it silently when that
     * doesn't hold. This does NOT loosen the wire gate: route callers pass
     * nothing, so a client-supplied target is still checked against stored rows.
     */
    extraOwnedHostnames?: string[];
  } = {},
): Promise<AddDomainResult> {
  if (projectDomainCapabilities(project).hosting === "provider")
    throw new ValidationError("Manage custom domains through the hosting provider for this release.");

  // Reject obviously-bogus shapes before they ever reach the DB.
  const hostname = normalizeCustomHostname(data.hostname);

  if (!hostname) {
    throw new ValidationError("Hostname is required.");
  }
  if (isWildcardHostname(hostname)) {
    if (data.isPrimary) throw new ValidationError("Choose a concrete hostname as the primary domain. A wildcard cannot be opened as a site URL.");
    // Re-saves must obey the same rule as creation, including older rows that
    // stored an HTTP challenge for a wildcard.
    data = { ...data, sslChallenge: "dns-01", includeWww: false };
  }

  // The TypeBox schema (route-level tbValidator) already enforces the
  // hostname regex + length, so anything reaching this point is shaped
  // like a valid DNS name. But the schema doesn't know about managed
  // hostnames — those are free *.opsh.io subdomains that belong in
  // project.publicEndpoints (with domainType="free"), not in the custom-
  // domain table. Refuse them here so users don't accidentally claim a
  // managed slug via the "add custom domain" flow and bypass the free-
  // domain slug picker.
  const baseDomain = getRoutingBaseDomain().toLowerCase();
  if (hostname === baseDomain || hostname.endsWith(`.${baseDomain}`)) {
    throw new ValidationError(
      `${baseDomain} subdomains are free managed domains — set them in the project's public endpoints, not as a custom domain.`,
    );
  }

  // Block obvious junk: localhost / IP / single-label / path / scheme leftovers.
  if (!isValidCustomHostname(hostname)) {
    throw new ValidationError(`"${hostname}" is not a valid public hostname.`);
  }

  // Redirect target: validated against THIS project's hostname set (plus the row
  // being added), so a redirect can only ever point at a hostname the project
  // already owns — never off-site, never at itself, never round a loop.
  const redirect = normalizeRedirect(data);
  if (redirect.redirectTo) {
    const peers = await repos.domain.listByProject(data.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return []; });
    assertRedirectTargets([
      ...peers
        .filter((peer) => peer.hostname.toLowerCase() !== hostname)
        .map((peer) => ({ hostname: peer.hostname, redirectTo: peer.redirectTo })),
      ...(opts.extraOwnedHostnames ?? [])
        .filter((owned) => normalizeCustomHostname(owned) !== hostname)
        .map((owned) => ({ hostname: owned })),
      { hostname, redirectTo: redirect.redirectTo },
    ]);
  }

  const existing = await repos.domain.findByHostname(hostname);
  if (existing && existing.projectId !== data.projectId) {
    throw new ConflictError(`Domain "${hostname}" is already in use`);
  }
  if (data.operatorManagedOrigin ?? existing?.operatorManagedOrigin) {
    if (!(data.externalIngress ?? existing?.externalIngress) || existing?.manualSsl || redirect.redirectTo || existing?.redirectTo) {
      throw new ValidationError("Operator-managed routing requires external ingress without an OpenShip certificate or redirect.");
    }
    if (platform().target === "cloud" || isControlPlaneProject(project) ||
        (existing && existing.domainType !== "custom")) {
      throw new ValidationError("Only self-hosted custom domains support operator-managed routing.");
    }
    const { deployTarget } = await resolveProjectLiveDeployTarget(project);
    if (!projectDomainCapabilities({ ...project, deployTarget }).selfHostedEdge || (existing && await repos.ingress.forDomain(existing.id))) {
      throw new ValidationError("OpenShip manages the origin for this deployment or tunnel.");
    }
  }

  // Passwords can be saved before the domain exists. Serialize the transition
  // with changeRouteProtection so an enabled policy remains enforceable.
  if ((data.operatorManagedOrigin || (data.externalIngress && !existing?.externalIngress)) &&
      (await repos.routeProtection.list(project.id)).some(policy => policy.hostname === hostname && hasRouteProtection(policy))) {
    throw new ValidationError("Remove Cloudflare and password protection before handing this route to your own proxy.");
  }
  if (existing) {

    // Connecting a custom domain is a two-step dashboard flow: create the
    // pending domain row, then attach it to publicEndpoints. If the second
    // request is interrupted (for example while a remote live-route apply is
    // still running), retrying must resume from the existing row instead of
    // trapping the user behind a same-project "already in use" conflict.
    const patch: Partial<Domain> = {};
    if (data.sslChallenge !== undefined && existing.sslChallenge !== data.sslChallenge) {
      patch.sslChallenge = data.sslChallenge;
    }
    if (data.externalIngress !== undefined && existing.externalIngress !== data.externalIngress) {
      patch.externalIngress = data.externalIngress;
    }
    if (data.operatorManagedOrigin !== undefined && existing.operatorManagedOrigin !== data.operatorManagedOrigin) {
      patch.operatorManagedOrigin = data.operatorManagedOrigin;
    }
    // A plain re-save must not clear a separately configured redirect.
    if (
      redirect.redirectTo &&
      (existing.redirectTo !== redirect.redirectTo || existing.redirectStatus !== redirect.redirectStatus)
    ) {
      patch.redirectTo = redirect.redirectTo;
      patch.redirectStatus = redirect.redirectStatus;
    }

    if (Object.keys(patch).length > 0) {
      await repos.domain.update(existing.id, patch);
    }
    if (data.operatorManagedOrigin) {
      // A stale advisory must not make a saved handoff look like a failed request.
      await clearOriginRouteWarning(project, hostname).catch(error => {
        observeCaughtError(error, "platform/engine/modules/domains/domain.service");
      });
    }
    if (data.isPrimary && !existing.isPrimary) {
      await repos.domain.setPrimary(data.projectId, existing.id);
    }
    // Re-saving with the toggle on must be able to ADD the www row that a first
    // save (or an older build) never created.
    const resaveWww = data.includeWww ? await addWwwSibling(ctx, project, data, hostname) : null;

    const domain = {
      ...existing,
      ...patch,
      ...(data.isPrimary ? { isPrimary: true } : {}),
    };
    const records = await recordsAfterDomainSave(domain, project, ctx.organizationId, !!data.includeWww);
    return { domain, records, ...resaveWww };
  }

  /**
   * Is the edge ALREADY serving this hostname from a vhost Openship lost track of?
   *
   * The DB conflict check above is the only gate on claiming a hostname, and it
   * only knows about `domain` rows. Edge config lives on the host and outlives
   * those rows by design — record-only delete keeps the vhost serving on purpose —
   * so a hostname can be free in the DB while something is still answering on it.
   *
   * ADVISORY, never a block. Re-claiming a hostname whose forgotten vhost is still
   * up is the normal recovery flow, and the next deploy rewrites that vhost
   * wholesale (`registerRoute` replaces the whole file, and static-vs-proxy is an
   * exclusive choice inside it). What was missing is being TOLD: if the deploy's
   * route apply then fails — routing is best-effort, deliberately — the old site
   * keeps serving under the new owner's hostname with nothing anywhere saying so.
   * A static leftover is the bad case: it answers 200 with the previous project's
   * files rather than 502ing like a dead upstream would.
   */
  const preexisting = await untrackedSiteFor(hostname);

  const token = generateToken(hostname);

  const isWildcard = isWildcardHostname(hostname);
  const sslChallenge = isWildcard ? "dns-01" : data.sslChallenge ?? "http-01";

  const domain = await repos.domain.create({
    projectId: data.projectId,
    hostname,
    // User-added via POST /domains is always a CUSTOM domain (free
    // managed slugs come in via publicEndpoints — see check above).
    domainType: "custom",
    // Brand-new domain — must be DNS-verified before it's active.
    // The `/verify` endpoint runs the CNAME + TXT check and flips this.
    verified: false,
    status: "pending",
    isPrimary: data.isPrimary ?? false,
    externalIngress: data.externalIngress ?? false,
    operatorManagedOrigin: data.operatorManagedOrigin ?? false,
    sslChallenge,
    verificationToken: token,
    redirectTo: redirect.redirectTo,
    redirectStatus: redirect.redirectStatus,
  });

  if (data.isPrimary) {
    await repos.domain.setPrimary(data.projectId, domain.id);
  }

  // "Include www" is a REQUEST FOR A SECOND HOSTNAME, so it has to exist as its own
  // row: verification, DNS records, SSL and routing are all keyed per row. Without
  // this the toggle set a flag nothing ever read (issue #289).
  //
  // Best-effort: the apex is what the caller asked for and already succeeded. A www
  // that can't be claimed (already taken by another project, invalid) must not undo
  // it — the apex stays, and the operator can add www by hand.
  const www = data.includeWww ? await addWwwSibling(ctx, project, data, hostname) : null;

  const records = await recordsAfterDomainSave(domain, project, ctx.organizationId, !!data.includeWww);

  // DNS is not written here. Auto-configuration is on-demand (planDomainDns /
  // applyDomainDns): the operator sees what would change and presses to apply,
  // so a fresh add always returns the records to paste and never silently touches
  // a zone. removeDomain still releases what we wrote — cleanup is not a surprise.

  return {
    domain,
    records,
    ...www,
    // Only present when there IS something to say, so callers can spread it and
    // clients can treat its absence as "nothing was already serving this".
    ...(preexisting ? { preexistingEdgeSite: preexisting } : {}),
  };
}

/**
 * "Include www" asks for a SECOND routable hostname, not a flag on the apex row: the
 * edge binds one `server_name` per row, so the variant only exists once it HAS a row,
 * which then verifies and certs entirely on its own.
 *
 * Recurses through `addDomain` on purpose: hostname validation, the cross-project
 * conflict check and the interrupted-connect retry path all live there and must apply
 * to the variant too. Runs AFTER the apex so an apex conflict aborts before we mint a
 * sibling, and the apex keeps `isPrimary`.
 *
 * The sibling is created REDIRECTING to the apex (301). Two hostnames serving the
 * same app is duplicate content; the toggle's intent is "cover www too", and the
 * direction is editable per row afterwards (see domain-redirect.ts).
 *
 * Returns what happened so the caller can SURFACE it. A failure here used to be a
 * `console.warn` the operator never saw: the toggle looked like it worked, and the
 * missing sibling only showed up later as a www that never resolved.
 *
 * NOTE: the row alone is not enough — `syncProjectPublicRoutes` deletes project-level
 * rows the submitted endpoint list omits, so the caller must also include
 * `www.<apex>` in `publicEndpoints` (the dashboard does this in the same save).
 */
async function addWwwSibling(
  ctx: RequestContext,
  project: Project,
  data: TAddDomainBody,
  hostname: string,
): Promise<{ www?: { id: string; hostname: string }; wwwError?: string }> {
  const www = wwwSiblingHostname(hostname);
  if (!www) return {};
  try {
    const result = await saveDomain(
      ctx,
      project,
      {
        projectId: data.projectId,
        hostname: www,
        isPrimary: false,
        externalIngress: data.externalIngress,
        redirectTo: hostname,
      },
      // The apex was created/confirmed by the call we're inside — see
      // `extraOwnedHostnames`.
      { extraOwnedHostnames: [hostname] },
    );
    return { www: { id: result.domain.id, hostname: result.domain.hostname } };
  } catch (err) {
    const message = safeErrorMessage(err);
    errorDiagnostics.warn("platform/engine/modules/domains/domain.service", `[domains] ${www} not added: ${message}`, err);
    return { wwwError: `${www} couldn't be added: ${message}` };
  }
}

/**
 * Ensure a PENDING custom domain row exists for a SERVICE route, so a
 * service-based project's custom domain flows through the exact same
 * DNS-preflight → pending → verify → SSL pipe as a single-app custom domain.
 * This is the row the routing UI keys Verify / DNS-records / SSL actions on —
 * previously only minted at deploy time (and force-verified), which is why
 * service routes were stuck "Pending" with an edit-only menu.
 *
 * Idempotent: an existing row keeps its verification state (already-verified
 * domains stay green); we only backfill its service/port/type identity.
 */
/** Resolve the shared ownership gate without changing a service or domain row. */
export async function resolveServiceDomainOwnership(opts: {
  projectId: string;
  hostname: string;
}): Promise<{ hostname: string; existing: Domain | null; mayOwn: boolean }> {
  const hostname = normalizeCustomHostname(opts.hostname);
  // THROW (was: silent return) so a per-service custom domain gets the same
  // "row + Verify button, or a clear error" contract as project-level addDomain
  // — previously an invalid/taken hostname minted no row and the route card
  // silently showed no Verify affordance with zero feedback.
  if (!isValidCustomHostname(hostname)) {
    throw new ValidationError(`"${opts.hostname}" is not a valid custom domain.`);
  }

  // Project-scoped lookup — only ever read/mutate a row THIS project owns.
  const existing = await repos.domain.findByHostnameForProject(opts.projectId, hostname);
  if (existing) return { hostname, existing, mayOwn: true };

  // hostname carries a GLOBAL unique constraint. If another project owns it we
  // must neither create (collision) nor touch theirs (cross-tenant write) —
  // surface it as a conflict (matches addDomain) instead of silently skipping.
  const foreign = await repos.domain.findByHostname(hostname);

  // Same general question the deploy path asks — see lib/domain-claims. A hostname
  // another subsystem owns can still be routable by this project, and the claim decides
  // that, not this function. Asked even when there is NO row, for the reason documented
  // there.
  if (await routableWithoutOwnership(hostname, opts.projectId, foreign)) {
    return { hostname, existing: null, mayOwn: false };
  }

  if (foreign) {
    throw new ConflictError(`The domain "${hostname}" is already connected to another project.`);
  }
  return { hostname, existing: null, mayOwn: true };
}

export async function ensurePendingServiceDomain(opts: {
  projectId: string;
  serviceId: string;
  hostname: string;
  targetPort?: number;
  redirectTo?: string;
  redirectStatus?: number;
}): Promise<{ created: boolean; domainId: string | null }> {
  const { hostname, existing, mayOwn } = await resolveServiceDomainOwnership(opts);
  if (existing) {
    const patch: Record<string, unknown> = {};
    if (opts.redirectTo !== undefined) Object.assign(patch, normalizeRedirect(opts));
    if ((existing.serviceId ?? null) !== opts.serviceId) patch.serviceId = opts.serviceId;
    if (opts.targetPort != null && (existing.targetPort ?? null) !== opts.targetPort) {
      patch.targetPort = opts.targetPort;
    }
    if ((existing.domainType ?? null) !== "custom") patch.domainType = "custom";
    if (Object.keys(patch).length > 0) await repos.domain.update(existing.id, patch);
    return { created: false, domainId: existing.id };
  }
  if (!mayOwn) return { created: false, domainId: null };

  // findOrCreate (not create) so a concurrent insert of the same brand-new
  // hostname races safely to the existing row instead of throwing 23505 — the
  // caller path (createService) isn't wrapped in a try/catch.
  const result = await repos.domain.findOrCreateWithStatus({
    projectId: opts.projectId,
    serviceId: opts.serviceId,
    hostname,
    domainType: "custom",
    targetPort: opts.targetPort,
    ...(opts.redirectTo !== undefined ? normalizeRedirect(opts) : {}),
    verified: false,
    status: "pending",
    isPrimary: false,
    sslChallenge: isWildcardHostname(hostname) ? "dns-01" : "http-01",
    verificationToken: generateToken(hostname),
  });
  if (result.domain.projectId !== opts.projectId) {
    throw new ConflictError(`The domain "${hostname}" is already connected to another project.`);
  }
  return { created: result.created, domainId: result.domain.id };
}

/**
 * Tear down a service-derived custom domain row when the service stops routing
 * that hostname (custom domain cleared, switched to free, or port removed). The
 * live proxy is already unregistered by reconcileProjectRoutes; this removes the
 * now-orphaned DB row so the domains list stays a true source of truth.
 *
 * Scoped: only deletes a row THIS service owns (matching serviceId) — never a
 * single-app or cross-service domain that happens to share the hostname.
 */
export async function removeServiceDomain(opts: {
  serviceId: string;
  hostname: string;
}): Promise<void> {
  const hostname = normalizeCustomHostname(opts.hostname);
  if (!hostname) return;

  const existing = await repos.domain.findByHostname(hostname);
  if (existing && (existing.serviceId ?? null) === opts.serviceId) {
    await repos.domain.remove(existing.id);
  }
}

// ─── Preview records (no DB write) ───────────────────────────────────────────

export async function previewRecords(
  hostname: string,
  organizationId?: string,
  includeWww = false,
  serverId?: string,
  projectId?: string,
) {
  let project: Project | undefined;
  if (projectId) {
    if (!organizationId) throw new NotFoundError("Project", projectId);
    const row = await repos.project.findById(projectId);
    assertResourceInOrg(row, "Project", organizationId, projectId);
    project = row;
  }
  const token = generateToken(hostname);
  return buildRecords(hostname, token, project, false, organizationId, includeWww, serverId);
}

// ─── Get DNS records (existing domain) ───────────────────────────────────────

export async function getDomainRecords(
  ctx: RequestContext,
  domainId: string,
  targetServerId?: string,
) {
  const { domain, project } = await getDomainWithAuth(domainId, ctx.organizationId);
  const token = domain.verificationToken ?? generateToken(domain.hostname);
  return buildRecords(
    domain.hostname,
    token,
    project,
    domain.externalIngress,
    ctx.organizationId,
    false,
    targetServerId,
  );
}

// ─── Auto-configure DNS (on-demand) ──────────────────────────────────────────

/**
 * The records a connected provider would write for THIS domain, as provider
 * inputs. Built from the same `buildRecords` the manual list shows, so the plan,
 * the apply and the "records to paste" can never diverge. Empty-value records
 * (target not yet resolved) are dropped — plan/provision treat "" as nothing to
 * write, so they would only pad the plan with un-actionable rows. Names are
 * restricted to this hostname's route and ownership proof. The managed Cloud
 * verifier can request a parent TXT, which DNS apply only adds within the
 * authorized zone.
 */
async function desiredDnsInputs(
  ctx: RequestContext,
  domainId: string,
  targetServerId?: string,
): Promise<{ hostname: string; inputs: DnsRecordInput[] }> {
  const { domain, project } = await getDomainWithAuth(domainId, ctx.organizationId);
  return dnsInputsForRoute(project, domain, targetServerId);
}

export async function dnsInputsForRoute(
  project: Project,
  domain: Pick<Domain, "hostname" | "verificationToken" | "externalIngress">,
  targetServerId?: string,
) {
  const token = domain.verificationToken ?? generateToken(domain.hostname);
  const built = await buildRecords(
    domain.hostname,
    token,
    project,
    domain.externalIngress,
    project.organizationId,
    false,
    targetServerId,
  );
  const { routeName, txtName } = dnsRecordHosts(domain.hostname);
  const own = new Set([routeName.toLowerCase(), txtName.toLowerCase()]);
  const inputs = built.records
    .filter((record) => record.value && (own.has(record.name.toLowerCase()) || (record.type === "TXT" && record.append)))
    .map<DnsRecordInput>((record) => ({
      type: record.type,
      name: record.name,
      content: record.value,
      ...(record.type === "TXT" && record.append ? { append: true } : {}),
    }));
  return { hostname: domain.hostname, inputs };
}

/** Dry-run: what auto-configuring this domain's DNS would do. Reads only. */
export async function planDomainDns(
  ctx: RequestContext,
  domainId: string,
  targetServerId?: string,
  credentialId?: string,
): Promise<DnsPlanResult> {
  const { hostname, inputs } = await desiredDnsInputs(ctx, domainId, targetServerId);
  const scope = { domainId, userId: ctx.userId, serverId: targetServerId };
  return planRecords(ctx.organizationId, hostname, inputs, scope, credentialId);
}

/**
 * Write this domain's records through the connected provider, on operator press.
 *
 * No verify is kicked here on purpose (the reason `addDomain` never provisioned
 * inline): the records are seconds old, the resolver a verify would ask may still
 * hold a negative answer for the name, and a failed check burns one of Let's
 * Encrypt's per-hostname validation failures. The `domains:verify-pending` cron
 * picks the row up after its grace window — which is what that window is for.
 */
export async function applyDomainDns(
  ctx: RequestContext,
  domainId: string,
  planId: string,
  targetServerId?: string,
  deploymentRoute?: { replacement?: string },
): Promise<DnsProvisionResult> {
  const { hostname, inputs } = await desiredDnsInputs(ctx, domainId, targetServerId);
  if (inputs.some((record) => record.append)) {
    // Multiple proofs can share a TXT name. Require DNS administration when
    // writing these records through the organization's connected credentials.
    await authorization.authorize({ ...ctx, scopeMode: "fixed" }, {
      resourceType: "settings", resourceId: "*", action: "admin",
    });
    await requireOrganizationAdmin(ctx);
  }
  return applyReviewedRecords(
    ctx.organizationId,
    hostname,
    inputs,
    { domainId, userId: ctx.userId, serverId: targetServerId },
    planId,
    deploymentRoute,
  );
}

/**
 * Flip a row to verified + SSL active (+ promote), reusing an existing cert.
 *
 * One transaction, because the three writes describe one outcome. As separate
 * awaits, a failure in the middle left the row verified with no active SSL — and
 * the cert is already on disk by this point, so the box serves the domain while the
 * dashboard still shows it pending, with nothing to retry.
 */
export async function markDomainVerifiedActive(
  domain: Domain,
  domainId: string,
  ssl: {
    issuer?: string;
    expiresAt?: string;
    manualSsl?: boolean;
    sslStatus?: "active" | "external" | "provisioning";
  },
): Promise<void> {
  const promote =
    domain.projectId && domain.domainType === "custom" && !domain.redirectTo && !isWildcardHostname(domain.hostname)
      ? { projectId: domain.projectId }
      : undefined;
  await repos.domain.markVerifiedActive(domainId, {
    sslStatus: ssl.sslStatus ?? "active",
    ...(ssl.manualSsl ? { manualSsl: true } : {}),
    ...(ssl.issuer ? { sslIssuer: ssl.issuer } : {}),
    ...(ssl.expiresAt ? { sslExpiresAt: new Date(ssl.expiresAt) } : {}),
    ...(promote ? { promote } : {}),
  });
}

/**
 * Bare-metal edge, but the SSL executor lands INSIDE a container: every SSL op
 * (certbot, cert read, vhost write) then hits the container's own (empty)
 * `/etc/letsencrypt`, not the host's bare OpenResty — so it silently no-ops.
 *
 * Probed THROUGH the resolved host executor (not the API's own `node:fs`) so the
 * verdict reflects where SSL ops ACTUALLY land: a bare API's LocalExecutor OR an
 * SSH-to-host executor targets the real host (no container marker → reachable);
 * only a containerized API with no host channel lands in a container. Docker-edge
 * mode shares the cert volume, so it's never "unreachable" there.
 */
async function edgeHostUnreachable(ctx: RequestContext, project: Project): Promise<boolean> {
  if (process.env.OPENSHIP_EDGE_MODE === "docker") return false;
  // Only the LOCAL host-server can be "unreachable from a container" (a
  // containerized API with no host channel). A REMOTE server is reached over SSH
  // by definition — the SSH executor lands on its host, never a container — so
  // skip the probe entirely (it's a wasted SSH round-trip that would otherwise be
  // the FIRST, feedback-less blocking call and make verify look hung).
  const serverId = await resolveServerIdForProject(project);
  if (!serverId) return false;
  const server = await repos.server
    .getInOrganization(serverId, ctx.organizationId)
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
  if (!server?.isLocal) return false;
  return (
    sshManager
      .withHostExecutor(
        async (exec) =>
          (await exec.exists("/.dockerenv").catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return false; })) ||
          (await exec.exists("/run/.containerenv").catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return false; })),
      )
      // Acquiring the host channel THROWS when the API is containerized with no
      // channel provisioned — which is precisely this function's "unreachable" case,
      // so it must answer TRUE. Answering false would let verify march on to a
      // certbot attempt that fails far from the cause, instead of surfacing
      // HOST_CHANNEL_HINT below.
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return true; })
  );
}

const HOST_CHANNEL_HINT =
  "This server runs a bare-metal edge, but Openship's API is in a container that can't reach the host's " +
  "OpenResty or /etc/letsencrypt to manage TLS. Provision the host SSH channel (OPENSHIP_HOST_SSH_*, e.g. " +
  "via `openship up`), or bind-mount the host's /etc/letsencrypt + OpenResty sites into the API container.";

/** Guard a hostname before it's interpolated into a filesystem path (defence in
 *  depth — the row is already validated at creation). */
function isPathSafeHostname(hostname: string): boolean {
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(hostname) && !hostname.includes("..");
}

/**
 * Migration / first-publish SSL reuse. When a custom-domain row is freshly minted
 * for a hostname the SERVER ALREADY serves — an Openship re-migration on the same
 * box, or a foreign reverse proxy (nginx/caddy/apache/traefik, bare OR container)
 * we're taking over — adopt the cert that's already there instead of re-issuing via
 * ACME (which fails behind Cloudflare, or when the cert isn't at certbot's standard
 * path). Sources, in order, each read on the executor that can actually see it:
 *   1. certbot's /etc/letsencrypt on the serving host, via the platform provider
 *      (verifyExistingCert).
 *   2. certbot's lineage dirs read as plain files. On the local box that store is a
 *      1:1 bind mount in the api container, so this reads it THERE and needs no host
 *      channel (`withCertStoreExecutor`). Includes the `-0001` re-issue lineages,
 *      which a bare `live/<host>` lookup misses entirely.
 *   3. whatever the edge proxy itself serves, via `edgeProxy().certFor()` — our
 *      OpenResty at a non-standard path, an nginx/apache declared path, caddy's
 *      own cert store, or traefik's acme.json.
 *
 * Every candidate goes through `validateCertFor`, so a cert that doesn't cover this
 * hostname or has already expired is REJECTED rather than installed — the row stays
 * pending for the ACME path instead of serving a name-mismatched cert under a green
 * padlock.
 *
 * Self-hosted only; best-effort + non-fatal (domains never fail a deploy, see
 * [[domains-never-fail-deploy]]). Returns true when it adopted a cert.
 */
export async function reuseServerCertForDomain(
  ctx: RequestContext,
  domainId: string,
): Promise<boolean> {
  try {
    const { domain, project } = await getDomainWithAuth(domainId, ctx.organizationId);
    if (domain.verified) return true; // already good — nothing to reuse
    // Cloud domains verify via Oblien (CNAME); reuse is a self-hosted concept.
    if (platform().target === "cloud" || project.workspaceId) return false;
    // Can't reach the host from inside the container → nothing to reuse here; the
    // manual Verify surfaces the actionable host-channel hint.
    if (await edgeHostUnreachable(ctx, project)) {
      errorDiagnostics.warn("platform/engine/modules/domains/domain.service", `[DOMAIN] cert reuse skipped for ${domain.hostname}: ${HOST_CHANNEL_HINT}`);
      return false;
    }

    /**
     * Install an adopted cert and flip the row.
     *
     * `manualSsl` is set ONLY for a cert certbot can't reissue. It used to be set
     * unconditionally, and `tlsIssuedElsewhere` reads it as "not ours to renew", so
     * the SSL scheduler filtered the row out of every renewal batch — an adopted
     * 90-day Let's Encrypt cert was never renewed and the domain went dark on day
     * 90. A public-ACME-issued cert is ours to renew; a Cloudflare Origin CA or
     * internal-PKI cert genuinely isn't.
     */
    const installReused = async (cert: AdoptedCert) => {
      const result = await installDomainCert(domain.hostname, cert, {
        projectId: domain.projectId ?? undefined,
        allowUnverified: true,
      });
      await markDomainVerifiedActive(domain, domainId, {
        issuer: cert.renewable ? "reused" : cert.issuer,
        ...(cert.renewable ? {} : { manualSsl: true }),
        expiresAt: result.expiresAt || cert.expiresAt,
      });
      console.log(
        `[DOMAIN] adopted cert for ${domain.hostname} from ${cert.source} ` +
          `(issuer "${cert.issuer}", expires ${cert.expiresAt}, ` +
          `${cert.renewable ? "renewable by certbot" : "manual — certbot can't reissue"})`,
      );
    };

    // 1. A cert is already at certbot's standard path, reachable via the platform
    //    provider (host-anchored for the local server-host).
    const existing = await verifyExistingCert(domain.hostname, {
      projectId: domain.projectId ?? undefined,
    }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
    if (existing?.verified) {
      await markDomainVerifiedActive(domain, domainId, {
        issuer: existing.issuer,
        expiresAt: existing.expiresAt || undefined,
      });
      return true;
    }

    const rejections: string[] = [];

    // 2. Read certbot's store directly — covers a bare-metal edge whose certs live on
    //    the host. On the local box that store is a 1:1 bind mount in the api
    //    container, so this must NOT go over the host channel: a firewalled or
    //    switched-off channel would make an adoptable cert unreadable and send the
    //    domain to ACME instead (#490). See `withCertStoreExecutor`.
    if (isPathSafeHostname(domain.hostname)) {
      const hostCert = await withCertStoreExecutor(project, async (exec) => {
        for (const base of await certbotLineageDirs(exec, domain.hostname)) {
          const certPem = await readEdgeFile(exec, `${base}/fullchain.pem`);
          const keyPem = await readEdgeFile(exec, `${base}/privkey.pem`);
          if (!certPem.trim() || !keyPem.trim()) continue;
          const candidate = validateCertFor(domain.hostname, { certPem, keyPem }, base);
          if (candidate.cert) return candidate.cert;
          rejections.push(candidate.reason);
        }
        return null;
      }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
      if (hostCert) {
        await installReused(hostCert);
        return true;
      }
    }

    // 3. Whatever the edge proxy currently serves for this host — one reader for
    //    every proxy kind, so caddy's store and traefik's acme.json are reachable
    //    here and not just declared nginx/apache paths.
    const fromProxy = await withServerHostExecutor(project, async (exec) => {
      const proxy = await edgeProxy(exec);
      if (!proxy) return null;
      const candidate = await proxy.certCandidateFor(domain.hostname);
      if (candidate.cert) return candidate.cert;
      rejections.push(candidate.reason);
      return null;
    }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
    if (fromProxy) {
      await installReused(fromProxy);
      return true;
    }

    // Nothing adoptable. Say WHY when we found material and turned it down — a
    // silent fallthrough to ACME looks identical to "there was no cert", and these
    // are the two cases an operator debugging a pending domain needs to tell apart.
    if (rejections.length > 0) {
      errorDiagnostics.warn("platform/engine/modules/domains/domain.service", `[DOMAIN] no reusable cert for ${domain.hostname}: ${rejections.join("; ")}`);
    }
    return false;
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/domains/domain.service", `[DOMAIN] cert reuse failed for ${domainId}:`, safeErrorMessage(err), err);
    return false;
  }
}

// ─── Verify ──────────────────────────────────────────────────────────────────
//
// Checks DNS records and, on success, marks verified + active, promotes
// to primary (when no other custom primary exists), and fires SSL
// provisioning in the background. The SSL provider re-registers the
// route with TLS internally, so no explicit route reconciler is needed.

interface DomainVerifyOptions {
  onLog?: (line: string) => void;
  force?: boolean;
  /** Explicit certificate setup checks the serving host even if metadata is active. */
  recheck?: boolean;
  /** The automatic sweep completes cloud TLS in its second, locked phase. */
  deferSsl?: boolean;
}

export async function verifyDomain(
  ctx: RequestContext,
  domainId: string,
  opts: DomainVerifyOptions = {},
): Promise<DomainVerification> {
  // Admission failures never count as a failed DNS check. Read the owner and
  // current state inside the lock, including on sweep and stream retries.
  return withDomainVerification(ctx.userId, domainId, async () => {
    const { domain, project } = await getDomainWithAuth(domainId, ctx.organizationId);
    try {
      const ingress = domain.externalIngress ? await repos.ingress.forDomain(domainId) : undefined;
      if (ingress) {
        opts.onLog?.("Checking managed tunnel, DNS and Access setup…");
        await (await import("../ingress/service")).reconcileHostname(ingress);
        const current = await repos.ingress.forDomain(domainId);
        const verified = current?.status === "ready";
        return {
          verified, cnameVerified: verified, txtVerified: verified,
          message: verified ? "Cloudflare Tunnel, DNS and Access setup is complete."
            : current?.error ?? "Managed ingress setup is still in progress.",
          sslStatus: verified ? "external" : domain.sslStatus,
        };
      }
      return await checkDomain(ctx, domainId, domain, project, opts);
    } catch (error) {
      // The ordinary negative results below already persist their reason. This
      // catches failures before those checks (for example resolving the server).
      // Verified TLS failures are recorded once by manageDomainSsl.
      if (error instanceof AppError && error.code === "DOMAIN_CHECK_STALE") throw error;
      if (!domain.verified) await repos.domain.recordVerifyFailure(domainId, safeErrorMessage(error));
      throw error;
    }
  });
}

async function checkDomain(
  ctx: RequestContext,
  domainId: string,
  domain: Domain,
  project: Project,
  opts: DomainVerifyOptions,
) {
  const log = (line: string) => opts.onLog?.(line);

  if (domain.verified) {
    if (opts.force || opts.recheck || needsDomainSslCheck(domain)) {
      log("Checking the server's certificate and completing HTTPS if needed…");
      const result = await manageDomainSsl(domain.hostname, {
        action: "provision",
        projectId: project.id,
        onLog: opts.onLog,
        force: opts.force,
      });
      if (!result.verified || !result.expiresAt) {
        const current = await repos.domain.findById(domainId);
        throw new ValidationError(
          current?.lastVerifyError ?? "HTTPS could not be verified on the serving host.",
        );
      }
      return {
        verified: true,
        cnameVerified: true,
        txtVerified: true,
        message: "Domain verified — HTTPS certificate confirmed.",
        sslStatus: "active",
      };
    }
    return {
      verified: true,
      cnameVerified: true,
      txtVerified: true,
      message: "Already verified",
      sslStatus: domain.sslStatus,
    };
  }

  const external = domain.externalIngress;
  const { target } = platform();
  // SaaS can also manage customer-owned servers. Their certificates are issued
  // through the serving edge after the organization proves hostname ownership.
  const destination = target === "cloud" && !external
    ? await resolveCloudDnsDestination(ctx.organizationId, project)
    : undefined;
  if (target === "cloud" && (external || destination?.kind === "connected")) {
    const proof = organizationDomainProof(domain.hostname, ctx.organizationId);
    const records = await resolveRecords(proof.name, "TXT");
    if (!records.includes(proof.value)) {
      const message = `Add the TXT record shown in DNS records for ${proof.name} to verify domain ownership.`;
      const attempts = await repos.domain.recordVerifyFailure(domainId, message);
      return { verified: false, cnameVerified: false, txtVerified: false, attempts, message };
    }
  }

  if (external) {
    log("External ingress — TLS handled upstream; marking verified without issuing a cert.");
    await markDomainVerifiedActive(domain, domainId, { sslStatus: "external" });
    return {
      verified: true,
      recordVerified: true,
      cnameVerified: true,
      txtVerified: true,
      message: "Domain verified — TLS is handled by your external ingress; no certificate is issued here.",
      sslStatus: "external",
    };
  }

  // ACME checks the serving hostname even behind a proxy whose addresses
  // differ from the connected server's SSH address.
  if (destination?.kind !== "managed") {
    const txtVerified = destination?.kind === "connected";
    // A containerized API with no host channel can't drive certbot on the bare
    // host edge — running it would fail confusingly against the container's own
    // /etc/letsencrypt. Surface the actionable reason instead.
    if (await edgeHostUnreachable(ctx, project)) {
      log(HOST_CHANNEL_HINT);
      const attempts = await repos.domain.recordVerifyFailure(domainId, HOST_CHANNEL_HINT);
      return {
        verified: false,
        recordVerified: false,
        cnameVerified: false,
        txtVerified,
        attempts,
        message: HOST_CHANNEL_HINT,
      };
    }

    // Fast-fail a dead/slow REMOTE server (~2.5s TCP probe) with a clear message
    // + immediate "connecting" feedback, instead of hanging on the full SSH
    // connect timeout while the modal sits on a blank "Connecting…".
    const serverId = destination?.server.id ?? await resolveServerIdForProject(project);
    if (serverId) {
      const server = await repos.server
        .getInOrganization(serverId, ctx.organizationId)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
      if (server && !server.isLocal) {
        log(`Connecting to ${server.name || server.sshHost || "the server"}…`);
        const { reachable } = await diagnoseServerConnection(ctx.organizationId, server);
        if (!reachable) {
          const message = `Can't reach ${server.sshHost || "the server"} — check that its connection is online, then Verify again.`;
          log(message);
          const attempts = await repos.domain.recordVerifyFailure(domainId, message);
          return {
            verified: false,
            recordVerified: false,
            cnameVerified: false,
            txtVerified,
            attempts,
            message,
          };
        }
      }
    }

    // Reuse an already-valid cert instead of always re-issuing. A read-only
    // probe (no ACME) on the serving host — reachability was just confirmed
    // above, so if the edge already holds a cert with comfortable life left
    // (beyond the renewal window) the domain is proven reachable AND TLS is
    // live, so Verify succeeds without spending a Let's Encrypt issuance. A
    // missing/near-expiry cert falls through to issuance below (which is itself
    // locked + rechecks). `?force=1` skips this to force a fresh cert.
    if (!opts.force) {
      const existing = await verifyExistingCert(domain.hostname, {
        projectId: domain.projectId ?? undefined,
        activate: true,
      }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
      const daysLeft = existing?.expiresAt
        ? (new Date(existing.expiresAt).getTime() - Date.now()) / 86_400_000
        : -1;
      if (existing?.verified && daysLeft > SYSTEM.DOMAINS.SSL_RENEW_BEFORE_DAYS) {
        log(
          `A valid certificate is already present for ${domain.hostname} (expires ${existing.expiresAt.slice(0, 10)}) — reusing it. No new certificate requested.`,
        );
        await markDomainVerifiedActive(domain, domainId, {
          issuer: existing.issuer,
          expiresAt: existing.expiresAt,
        });
        return {
          verified: true,
          recordVerified: true,
          cnameVerified: true,
          txtVerified: true,
          message:
            "Domain verified — a valid certificate is already present; no new certificate was requested.",
          sslStatus: "active",
        };
      }
    }

    try {
      const isDns = domain.sslChallenge === "dns-01" || isWildcardHostname(domain.hostname);
      log(
        `Requesting a certificate for ${domain.hostname} (${
          isDns ? "DNS-01 via connected DNS provider" : "standalone HTTP-01 via the edge"
        })…`,
      );
      const result = await provisionDomainCertForVerify(domain.hostname, {
        projectId: domain.projectId ?? undefined,
        onLog: opts.onLog,
        force: opts.force,
        challenge: isDns ? "dns-01" : "http-01",
      });
      if (result.verified) {
        log("Certificate issued — marking the domain verified and SSL active.");
        await markDomainVerifiedActive(domain, domainId, result);
        return {
          verified: true,
          recordVerified: true,
          cnameVerified: true,
          txtVerified: true,
          message: "Domain verified — certificate issued.",
          sslStatus: "active",
        };
      }
      // certbot returned WITHOUT throwing but the cert isn't readable/usable
      // (reason "missing" = no cert on this edge → likely running against the
      // wrong edge/executor; "read_error" = cert present but unreadable). Surface
      // the reason so the failure mode is diagnosable, not a generic "not yet".
      const detail =
        result.reason === "read_error"
          ? "a certificate exists but couldn't be read on the edge"
          : "no certificate was produced on the edge that serves this domain";
      const message =
        `Couldn't confirm a certificate (${detail}). Make sure the domain points at this server (a CDN like ` +
        `Cloudflare in front is fine) and ports 80/443 are reachable, then Verify again.`;
      const attempts = await repos.domain.recordVerifyFailure(domainId, message);
      return {
        verified: false,
        recordVerified: false,
        cnameVerified: false,
        txtVerified,
        attempts,
        message,
      };
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/domains/domain.service");
      // summarizeCertbotFailure (adapters) already mapped this to the real cause
      // — DNS not resolving, :80 firewalled, or a proxy 404. Surface it verbatim.
      const message = safeErrorMessage(err);
      const attempts = await repos.domain.recordVerifyFailure(domainId, message);
      return {
        verified: false,
        recordVerified: false,
        cnameVerified: false,
        txtVerified,
        attempts,
        message,
      };
    }
  }

  // ── Cloud (Oblien-managed): CNAME via Oblien + ownership TXT ───────────────
  const { client } = await getNamespaceClient(ctx.organizationId, destination.workspaceId);
  const cloudDns = await checkCloudDomainDns(client, domain.hostname);
  let diagnostic = cloudDns.message;
  let verifiedRouting = cloudDns.verified;
  let sslStatus: "active" | "provisioning" = domain.sslStatus === "active" &&
    (!domain.sslExpiresAt || domain.sslExpiresAt.getTime() > Date.now()) ? "active" : "provisioning";
  let observedTls = false;
  const targetRecord = cloudDns.requiredRecords.cname;
  if (!cloudDns.cname && cloudDns.ownership === true && targetRecord?.target && project.activeDeploymentId) {
    // A proxy can hide the CNAME. Only inspect an existing binding for this
    // project's VM and route directory. A public certificate alone proves neither.
    const cert = await inspectCloudProjectHostname(project, destination.workspaceId, domain.hostname);
    if (cert && cert.reason !== "not_local") {
      const expected = { type: "CNAME" as const, name: domain.hostname, content: targetRecord.target, proxied: true };
      const dns = await planRecords(ctx.organizationId, domain.hostname, [expected]);
      verifiedRouting = dns.status === "matched" && dns.provider === "cloudflare" &&
        dns.records.length === 1 && dns.records[0].action === "in-sync";
      observedTls = cert.verified && !!cert.expiresAt && Date.parse(cert.expiresAt) > Date.now();
      if (verifiedRouting && observedTls) {
        await markDomainVerifiedActive(domain, domainId, cert);
        return {
          verified: true, cnameVerified: true, recordVerified: true, txtVerified: true,
          sslStatus: "active", message: "Cloudflare confirms the proxied CNAME. The project route and HTTPS are verified.",
        };
      }
      if (!verifiedRouting && dns.status === "none" && cloudDns.addressOnly && observedTls) {
        const message = `Ownership, this project's route and HTTPS are confirmed. Public DNS shows only IP addresses. ` +
          `If you use Cloudflare, connect the zone or temporarily switch this record to DNS only to confirm its target (${targetRecord.target}).`;
        const attempts = await repos.domain.recordUnconfirmedDns(domainId, {
          projectId: project.id, deploymentId: project.activeDeploymentId,
          hostname: domain.hostname, serviceId: domain.serviceId,
          issuer: cert.issuer, expiresAt: new Date(cert.expiresAt), message,
        });
        if (attempts === undefined)
          throw new AppError("The domain or deployment changed during verification. Refresh the project.", 409, "DOMAIN_CHECK_STALE");
        return {
          verified: false, recordVerified: false, cnameVerified: false, txtVerified: true,
          dnsTargetUnconfirmed: true, sslStatus: "active", attempts, message,
        };
      }
      if (verifiedRouting) sslStatus = "provisioning";
      const tls = observedTls ? "HTTPS is verified." : cert.reason === "pending"
        ? "The origin certificate is pending." : "HTTPS could not be verified.";
      diagnostic = `Ownership is verified and this project has a route for ${domain.hostname}. ${tls} ` +
        `Public DNS does not show the expected target ${targetRecord.target}. A proxy can hide it. ` +
        (dns.status === "matched" && dns.provider === "cloudflare"
          ? "Check the CNAME target and proxy setting in the connected Cloudflare zone."
          : "If you use Cloudflare, check the existing record or connect the zone so OpenShip can read its target.");
    }
  }
  if (verifiedRouting) {
    await markDomainVerifiedActive(domain, domainId, {
      sslStatus,
    });

    // The automatic sweep already owns the project lock and completes TLS in
    // phase 2. Do not start detached work that inherits this lock's async context
    // or races that phase with another attempt against the same domain.
    if (opts.deferSsl) {
      return {
        verified: true,
        cnameVerified: true,
        txtVerified: true,
        message: "Domain verified",
        sslStatus,
      };
    }

    // Background SSL provisioning. Don't await — the verify response stays fast
    // and the SSL status pill updates on the next list read. Failure is
    // non-fatal: HTTP route stays up, Renew + the ssl-scheduler recover it.
    //
    // Log before firing — this produces a visible "[DOMAIN] provisioning HTTPS"
    // line in the deploy log so operators know the ~1 min window is expected,
    // not a sign that SSL is broken (two users reported it as such: TODO.md).
    console.log(
      `[DOMAIN] provisioning HTTPS for ${domain.hostname} — route is live on HTTP; certificate expected in ~1 min`,
    );
    // A detached order must acquire its own session after verification returns.
    void trackBackgroundWork(runOutsideAdvisoryLock(() => manageDomainSsl(domain.hostname, {
      action: "provision",
      projectId: domain.projectId ?? undefined,
    }))
      .then((result) => {
        if (result.verified) {
          console.log(
            `[DOMAIN] HTTPS certificate issued for ${domain.hostname}${result.expiresAt ? ` (expires ${new Date(result.expiresAt).toISOString().slice(0, 10)})` : ""}`,
          );
        } else {
          errorDiagnostics.warn("platform/engine/modules/domains/domain.service",
            `[DOMAIN] HTTPS provisioning completed but cert not verified for ${domain.hostname}`,
          );
        }
      })
      .catch((err) => {
        errorDiagnostics.error("platform/engine/modules/domains/domain.service",
          `[DOMAIN] Background SSL provisioning failed for ${domain.hostname}:`,
          safeErrorMessage(err), err,
        );
      }));

    return {
      verified: true,
      cnameVerified: true,
      txtVerified: true,
      message: "Domain verified — SSL provisioning started",
      sslStatus: "provisioning",
    };
  }

  // Persist the failed attempt so the UI can distinguish never-tried /
  // propagating / persistently-failing, and so the auto-verify cron records
  // progress instead of leaving the row an eternal "pending".
  const message = diagnostic ?? `DNS is not configured for ${domain.hostname}.`;
  const attempts = await repos.domain.recordVerifyFailure(domainId, message, {
    clearObservedTls: !observedTls && domain.status === "dns_unconfirmed",
  });

  return {
    verified: false,
    recordVerified: cloudDns.cname,
    cnameVerified: cloudDns.cname, // TEMP alias — dashboard reads this until the Phase 4 UI unify
    txtVerified: cloudDns.ownership === true,
    attempts,
    message,
  };
}

// ─── Remove ──────────────────────────────────────────────────────────────────

export async function removeDomain(ctx: RequestContext, domainId: string) {
  const { project } = await getDomainWithAuth(domainId, ctx.organizationId);

  await withLiveProjectRuntimeMutation(project.id, async (liveProject) => {
    assertResourceInOrg(liveProject, "Domain", ctx.organizationId, domainId);
    const domain = await repos.domain.findById(domainId);
    if (!domain || domain.projectId !== liveProject.id) {
      throw new NotFoundError("Domain", domainId);
    }
    await removeLiveDomain(ctx, domain, liveProject);
  });
}

/** The complete domain + edge mutation, held under the project's runtime lock. */
async function removeLiveDomain(ctx: RequestContext, domain: Domain, project: Project) {
  const deployment = await findActiveDeployment(project).catch((error) => {
    observeCaughtError(error, "platform/engine/modules/domains/domain.service");
    return undefined;
  });
  try {
    // Tear the route down on the RIGHT host (remote server / cloud), not the
    // local orchestrator's OpenResty — reconcileProjectRoutes resolves the
    // deployment's own runtime and handles the cloud case.
    await reconcileProjectRoutes(project, {
      deployment: deployment ?? null,
      removes: [{ hostname: domain.hostname, isCustomDomain: domain.domainType === "custom" }],
    });
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/domains/domain.service", `[DOMAIN] Failed to remove route for ${domain.hostname}:`, err);
    if (project.workspaceId) {
      throw new AppError("Could not remove the cloud route. The domain was kept so you can retry.", 502, "CLOUD_ROUTE_REMOVAL_FAILED");
    }
  }

  // ── Take back the DNS records we wrote, and only those ───────────────────────
  // Apply DNS cleanup to both project and service domains.
  //
  // `releaseRecords` deletes only records carrying our ownership marker. Matching
  // on the name alone is what makes this dangerous: for an apex custom domain
  // these names ARE the zone apex, where the operator's MX, SPF TXT and CAA live,
  // and "remove this domain from Openship" must never take their mail with it.
  const released = await releaseRecords(ctx.organizationId, domain.hostname, domain.id).catch((err: unknown) => { observeCaughtError(err, "platform/engine/modules/domains/domain.service"); return ({ deleted: 0, reason: safeErrorMessage(err) }); });
  if (released.reason) {
    // Not fatal: a domain must stay removable from Openship when the provider is
    // unreachable. An orphan record is visible in the zone; a blocked delete isn't.
    errorDiagnostics.warn("platform/engine/modules/domains/domain.service", `[dns] could not fully clean up records for ${domain.hostname}:`, released.reason);
  }

  // ── Release the Cloud edge route BEFORE dropping the row ─────────────────────
  //
  // `reconcileProjectRoutes` above only tears down the route on the HOST (the
  // server's OpenResty, or a static page's custom domain); for a managed
  // `*.opsh.io` hostname the Cloud edge proxy is a separate record, and
  // `removeCloudProjectRoute` explicitly no-ops on it. So this used to drop the
  // domain row while leaving the edge route live: the old free URL kept resolving
  // to a project that no longer exists, and because managed slugs are globally
  // unique the org could later be REFUSED when re-claiming its own slug.
  //
  // Ordered edge-first, and it THROWS on failure, which is what makes the pair
  // effectively atomic: either the slot is genuinely free (route gone, row gone)
  // or nothing changed and the user can retry. Dropping the row first and failing
  // here would orphan the slug with nothing left to retry against — the one
  // outcome that is unrecoverable for the user. Idempotent upstream (an unknown
  // slug reports removed:false), so a retry after a partial failure is safe.
  const { failures: edgeFailures } = project.workspaceId
    ? { failures: [] }
    : await releaseManagedHostnames([domain.hostname], { organizationId: ctx.organizationId });
  if (edgeFailures.length > 0) {
    throw new AppError(
      `Couldn't release the free ${domain.hostname} route on Openship Cloud (${edgeFailures.join(", ")}). ` +
        `The domain was kept so you can retry — removing it now would leave the URL resolving and the name reserved.`,
      502,
      "MANAGED_EDGE_RELEASE_FAILED",
    );
  }

  // A service-scoped row is only HALF the routing config — the owning SERVICE row
  // also carries `exposed`/`domain`/`customDomain`/`publicEndpoints`. Deleting
  // just the domain row left the service still configured for that hostname,
  // which is why removing a free route then made every later action demand Cloud:
  // preflight's `servicesNeedCloud` kept seeing the stale *.opsh.io slug and
  // reported "Connect Openship Cloud to expose services on free *.opsh.io
  // subdomains" — even while the user was adding a CUSTOM domain.
  //
  // ONE transaction, because the two writes describe one outcome. As separate
  // awaits a failure between them recreates exactly that stale state, with the
  // row already gone so there's nothing left to retry against.
  const serviceRouting = domain.serviceId
    ? await resolveRemainingServiceRouting(project, domain.serviceId, domain.hostname)
    : null;

  if (domain.serviceId && serviceRouting) {
    await repos.domain.removeWithServiceRouting(domain.id, {
      serviceId: domain.serviceId,
      routing: serviceRouting,
    });
  } else {
    await repos.domain.remove(domain.id);
  }

  const meta = deployment?.meta as { edgeUnsynced?: boolean; deployWarning?: string } | null | undefined;
  const warning = meta?.deployWarning;
  if (
    deployment &&
    !project.workspaceId &&
    isCloudManagedHostname(domain.hostname) &&
    meta?.edgeUnsynced === true &&
    typeof warning === "string" &&
    isManagedEdgeWarningForHostname(warning, domain.hostname)
  ) {
    // The hostname is already removed. Keep deletion successful even if the
    // advisory cleanup fails, and leave other managed routes for Retry routing.
    try {
      const remaining = await repos.domain.listByProject(project.id);
      if (!remaining.some((row) => isCloudManagedHostname(row.hostname))) {
        await repos.deployment.clearRoutingWarning(deployment.id, warning);
      }
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/domains/domain.service");
    }
  }
}

/**
 * The routing columns a service should keep once `hostname` is gone: the
 * surviving endpoints, or fully unexposed when none remain — "exposed with no
 * hostname" is the state that produces a dead Pending route.
 *
 * Resolution without writes so the caller can commit it inside the
 * same transaction as the domain delete. Returns null when the service row is
 * missing, so the caller falls back to a plain delete.
 */
async function resolveRemainingServiceRouting(
  project: Project,
  serviceId: string,
  hostname: string,
): Promise<Record<string, unknown> | null> {
  const svc = await repos.service.findById(serviceId);
  if (!svc) return null;
  const target = hostname.toLowerCase();

  const domainByHostname = project.compositeRoutes?.length
    ? new Map((await repos.domain.listByProject(project.id)).map((domain) => [domain.hostname, domain]))
    : undefined;
  // A surviving alias becomes the port's primary endpoint when its original
  // hostname is removed. Otherwise normalizing the empty set disables it too.
  const remaining = resolveServiceRouteEndpoints({ project, service: svc, domainByHostname }).filter(
    (endpoint) => publicEndpointHostname(endpoint)?.toLowerCase() !== target,
  );

  // Still serving something → stay exposed on the survivors, with entry[0]
  // mirrored onto the scalar columns by normalizeRoutingFields.
  return remaining.length > 0
    ? { ...normalizeRoutingFields({ exposed: true, publicEndpoints: remaining }) }
    : { ...normalizeRoutingFields({ exposed: false }) };
}

// ─── SSL ─────────────────────────────────────────────────────────────────────

export async function renewDomainSsl(ctx: RequestContext, domainId: string) {
  const { domain } = await getDomainWithAuth(domainId, ctx.organizationId);

  // A manual cert can't be ACME-renewed — the operator must upload a fresh one.
  if (domain.manualSsl) {
    throw new ValidationError(
      "This domain uses a manually uploaded certificate. Upload a new certificate to renew it.",
    );
  }

  const result = await manageDomainSsl(domain.hostname, {
    action: "renew",
  });
  if (!result.verified && result.reason !== "pending") {
    throw new ValidationError(result.detail ?? "Renewal did not produce a valid certificate on the serving host.");
  }

  return {
    domain: domain.hostname,
    sslStatus: result.verified && result.expiresAt ? "active" : "provisioning",
    expiresAt: result.expiresAt,
    issuer: result.issuer,
    ...(result.detail ? { message: result.detail } : {}),
  };
}

/**
 * Recheck SSL: a READ-ONLY verification that the Let's Encrypt cert is actually
 * present + valid on the serving host (no certbot, no rate-limit cost). Recovers
 * a domain stuck in "provisioning" once its cert is in place, and confirms an
 * existing cert without re-issuing. The no-clobber persist (resolveSslPatch)
 * means a transient read failure leaves an "active" domain untouched.
 */
export async function verifyDomainSsl(ctx: RequestContext, domainId: string) {
  return withDomainVerification(ctx.userId, domainId, async () => {
    const { domain } = await getDomainWithAuth(domainId, ctx.organizationId);

    const result = await manageDomainSsl(domain.hostname, {
      action: "verify",
    });

    // Re-read the persisted row so the response reflects the no-clobber outcome
    // (a transient read failure leaves an existing "active" untouched).
    const updated = await repos.domain.findById(domainId);

    return {
      domain: domain.hostname,
      sslStatus: updated?.sslStatus ?? (result.verified ? "active" : "provisioning"),
      expiresAt: updated?.sslExpiresAt ?? (result.expiresAt || null),
      issuer: updated?.sslIssuer ?? result.issuer,
      verified: result.verified,
      ...(!result.verified
        ? {
            message:
              updated?.lastVerifyError ??
              "The HTTPS certificate could not be verified on the serving host.",
          }
        : {}),
    };
  });
}

/**
 * Install an operator-supplied certificate (BYO / Cloudflare Origin CA) for a
 * verified custom domain. Flips `manualSsl` on so the route planner serves TLS
 * from the uploaded cert and never runs certbot — the piece that gives an
 * externalIngress domain (Cloudflare Full-strict) a real cert at origin.
 */
export async function uploadDomainCert(ctx: RequestContext, domainId: string, cert: ManualCert) {
  const { domain } = await getDomainWithAuth(domainId, ctx.organizationId);

  const result = await installDomainCert(domain.hostname, cert, {
    projectId: domain.projectId ?? undefined,
    // Persist under the same lock as the install so a handoff cannot slip
    // between the proxy write and the manual certificate flag.
    onInstalled: async (current, installed) => {
      await repos.domain.updateSsl(current.id, {
        manualSsl: true,
        sslStatus: "active",
        sslIssuer: "manual",
        sslExpiresAt: installed.expiresAt ? new Date(installed.expiresAt) : undefined,
      });
    },
  });
  if (!result.verified) throw new ValidationError("The server could not verify the uploaded certificate.");

  return {
    domain: domain.hostname,
    sslStatus: "active",
    expiresAt: result.expiresAt,
    issuer: "manual",
  };
}

// ─── Batch pending verification ──────────────────────────────────────────────
//
// Cron / on-demand entrypoint that re-checks DNS for every domain still in
// `pending` state and old enough that the user has had time to add the
// records. Mirrors `renewExpiringCerts` but for the verification half of
// the lifecycle. Called from POST /domains/verify-pending (admin/cron) and
// safe to invoke from a Kubernetes CronJob / systemd timer / external
// scheduler — does not require an authenticated user context.

export interface PendingVerificationResult {
  verified: number;
  stillPending: number;
  failed: number;
  total: number;
  /** Phase 2: certs issued for already-verified domains that had none. */
  sslIssued?: number;
  /** Phase 2: still without a cert, backed off for a later run. */
  sslRetrying?: number;
  details: Array<{
    hostname: string;
    status: "verified" | "still_pending" | "failed";
    message?: string;
    error?: string;
  }>;
}

/** Recheck the same eligibility query after queued routing/certificate work finishes. */
async function withDueDomain(
  candidate: Domain,
  organizationId: string | undefined,
  findDue: () => Promise<Domain[]>,
  check: (domain: Domain, project: Project) => Promise<void>,
): Promise<void> {
  if (!candidate.projectId) return;
  await withLiveProjectRuntimeMutation(candidate.projectId, async (project) => {
    if (!project.organizationId) return;
    if (organizationId && project.organizationId !== organizationId) return;
    // Another sweep or a manual retry may have succeeded, failed, or changed
    // ownership while we waited. Keep selection and execution on one policy.
    const [current] = await findDue();
    if (!current || current.projectId !== project.id) return;
    await check(current, project);
  });
}

/**
 * Phase 2 of the domain sweep: finish TLS for domains that are already verified but
 * never got a certificate.
 *
 * Reuses `manageDomainSsl("provision")`, the same locked/persisted issuance
 * primitive as the interactive flow. A read-only `verifyDomainSsl` recheck is
 * insufficient here: when the first ACME order genuinely failed there is no
 * certificate to discover. Best-effort per domain, matching the golden rule:
 * routing/TLS never fails anything, it only reports.
 */
async function issuePendingSsl(
  limit: number,
  organizationId?: string,
  contextFor?: DomainBatchContext,
): Promise<{ issued: number; retrying: number }> {
  const rows = await repos.domain.findPendingSsl(limit, organizationId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return []; });
  let issued = 0;
  let retrying = 0;

  for (const candidate of rows) {
    await withDueDomain(
      candidate,
      organizationId,
      () => repos.domain.findPendingSsl(1, organizationId, candidate.id),
      async (domain, project) => {
        if (tlsIssuedElsewhere(domain)) return;
        if (contextFor && !(await contextFor(domain.id, "provision"))) return;

        try {
          const result = await manageDomainSsl(domain.hostname, {
            action: "provision",
            projectId: project.id,
          });
          const after = await repos.domain.findById(domain.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return null; });
          if (result.verified && result.expiresAt && after?.sslStatus === "active") {
            issued++;
          } else {
            retrying++;
          }
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service");
          retrying++;
        }
      },
    );
  }

  return { issued, retrying };
}

/** Caller-triggered batches retain the caller's permissions for every row. */
export type DomainBatchContext = (id: string, action: "verify" | "provision" | "renew") => Promise<RequestContext | null>;

export async function verifyPendingDomains(opts?: {
  /**
   * Skip rows added within the last N minutes so a freshly-added domain
   * (still in the Verify-button click window) isn't yanked out from under
   * the user by the cron. Defaults to 10 minutes.
   */
  minAgeMinutes?: number;
  /** Cap iterations per call so a backlog doesn't lock the worker. */
  limit?: number;
  /**
   * Scope the sweep to a single org. REQUIRED for the HTTP `/verify-pending`
   * route (the caller's own org) — without it a tenant could enumerate and
   * trigger DNS/SSL on every other tenant's pending domains. Omitted only by
   * the trusted system `domains:verify-pending` cron, which sweeps instance-wide.
   */
  organizationId?: string;
}, contextFor?: DomainBatchContext): Promise<PendingVerificationResult> {
  const minAgeMinutes = opts?.minAgeMinutes ?? DOMAIN_VERIFY_GRACE_MS / 60_000;
  const limit = opts?.limit ?? 50;
  const cutoff = new Date(Date.now() - minAgeMinutes * 60_000);

  const pending = await repos.domain.findPendingVerification(cutoff, limit, opts?.organizationId);
  const result: PendingVerificationResult = {
    verified: 0,
    stillPending: 0,
    failed: 0,
    total: 0,
    details: [],
  };

  for (const candidate of pending) {
    await withDueDomain(
      candidate,
      opts?.organizationId,
      () => repos.domain.findPendingVerification(cutoff, 1, opts?.organizationId, candidate.id),
      async (domain, project) => {
        const context = contextFor
          ? await contextFor(domain.id, "verify")
          : buildBackgroundContext({
              userId: "",
              organizationId: project.organizationId,
              label: "domains:verify-pending",
            });
        if (!context) return;
        result.total++;

        try {
          // Share interactive verification, but leave cloud TLS to phase 2
          // instead of launching another attempt outside this critical section.
          const verifyResult = await verifyDomain(context, domain.id, { deferSsl: true });
          if (verifyResult.verified) {
            result.verified++;
            result.details.push({ hostname: domain.hostname, status: "verified" });
          } else if (verifyResult.dnsTargetUnconfirmed) {
            result.stillPending++;
            result.details.push({ hostname: domain.hostname, status: "still_pending", message: verifyResult.message });
          } else {
            result.failed++;
            result.details.push({
              hostname: domain.hostname,
              status: "failed",
              message: verifyResult.message,
            });
          }
        } catch (err) {
          if (err instanceof AppError && ["DOMAIN_VERIFICATION_BUSY", "DOMAIN_VERIFICATION_LIMIT", "DOMAIN_CHECK_STALE"].includes(err.code ?? "")) {
            result.stillPending++;
            result.details.push({ hostname: domain.hostname, status: "still_pending", message: err.message });
            return;
          }
          observeCaughtError(err, "platform/engine/modules/domains/domain.service");
          result.failed++;
          const message = safeErrorMessage(err);
          result.details.push({
            hostname: domain.hostname,
            status: "failed",
            error: message,
          });
        }
      },
    );
  }

  // Phase 2, same sweep: verified domains whose cert never landed.
  const ssl = await issuePendingSsl(limit, opts?.organizationId, contextFor)
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service"); return ({ issued: 0, retrying: 0 }); });
  result.sslIssued = ssl.issued;
  result.sslRetrying = ssl.retrying;

  return result;
}

export async function renewOrgCerts(ctx: RequestContext, contextFor?: DomainBatchContext) {
  const results: Array<{ domain: string; status: string; error?: string }> = [];

  for (let page = 1; ; page++) {
    const projects = await repos.project.listByOrganization(ctx.organizationId, { page, perPage: 1000 });
    const owned = projects.rows.filter((p) => p.organizationId === ctx.organizationId);
    const domainsByProject = await repos.domain.listByProjects(owned.map((p) => p.id));
    for (const p of owned) {
      for (const d of domainsByProject.get(p.id) ?? []) {
        if (d.status === "dns_unconfirmed" || (d.sslStatus !== "active" && d.sslStatus !== "error") || !d.sslExpiresAt) continue;
        if (tlsIssuedElsewhere(d)) continue;
        const daysLeft = (new Date(d.sslExpiresAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24);
        if (daysLeft >= SYSTEM.DOMAINS.SSL_RENEW_BEFORE_DAYS) continue;
        const context = contextFor ? await contextFor(d.id, "renew") : ctx;
        if (!context) continue;
        try {
          const renewal = await renewDomainSsl(context, d.id);
          results.push({
            domain: d.hostname,
            status: renewal.sslStatus === "active" ? "renewed" : "pending",
          });
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/domains/domain.service");
          results.push({ domain: d.hostname, status: "failed", error: safeErrorMessage(err) });
        }
      }
    }
    if (projects.rows.length < 1000 || page * 1000 >= projects.total) break;
  }

  return { renewed: results.filter((r) => r.status === "renewed").length, results };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function getDomainWithAuth(
  domainId: string,
  organizationId: string,
): Promise<{ domain: Domain; project: Project }> {
  const domain = await repos.domain.findById(domainId);
  if (!domain) throw new NotFoundError("Domain", domainId);

  const project = await repos.project.findById(domain.projectId);
  assertResourceInOrg(project, "Domain", organizationId, domainId);

  return { domain, project: project as Project };
}

// ── Record generation ────────────────────────────────────────────────────────

/**
 * A DNS record the user must add.
 *  - `name`: the fully qualified record name used for DNS lookups.
 *  - `host`: the name relative to the zone apex, for providers whose UI wants
 *    the sub-label (`@` for apex, `app` for a subdomain). Best-effort via a
 *    2-label registrable-domain heuristic (matches the cookie-domain logic in
 *    config/env.ts); slightly off for multi-part TLDs like `co.uk` — in which
 *    case the user should fall back to the always-correct `name`.
 */
type DnsRecord =
  | { type: "CNAME"; host: string; name: string; value: string }
  | { type: "A" | "AAAA"; host: string; name: string; value: string }
  | { type: "TXT"; host: string; name: string; value: string; append?: true };

/**
 * The sub-label of a hostname relative to its registrable domain, or null for
 * an apex. `app.example.com` → `app`; `a.b.example.com` → `a.b`;
 * `example.com` → null. 2-label heuristic (see DnsRecord.host caveat).
 */
export function relativeSubdomain(hostname: string): string | null {
  const labels = hostname.split(".").filter(Boolean);
  if (labels.length <= 2) return null;
  return labels.slice(0, labels.length - 2).join(".");
}

/**
 * The route record (A/CNAME) + TXT ownership record host+name for a hostname.
 * `name` is the FQDN and `host` is the zone-relative form.
 */
export function dnsRecordHosts(hostname: string): {
  routeHost: string;
  routeName: string;
  txtHost: string;
  txtName: string;
} {
  const sub = relativeSubdomain(hostname);
  return {
    routeHost: sub ?? "@",
    routeName: hostname,
    txtHost: sub ? `_openship-challenge.${sub}` : "_openship-challenge",
    txtName: `_openship-challenge.${hostname}`,
  };
}

function organizationDomainProof(hostname: string, organizationId: string): Extract<DnsRecord, { type: "TXT" }> {
  // DNS cannot publish a wildcard label inside the challenge name. The apex and
  // wildcard can coexist at the same TXT name with separate scoped values.
  const { txtHost, txtName } = dnsRecordHosts(isWildcardHostname(hostname) ? hostname.slice(2) : hostname);
  return {
    type: "TXT", host: txtHost, name: txtName,
    value: generateToken(hostname, organizationId), append: true,
  };
}

type CloudDnsDestination =
  | { kind: "managed"; workspaceId: string }
  | { kind: "connected"; server: Server };

async function resolveCloudDnsDestination(
  organizationId: string,
  project?: Project,
  serverId?: string,
): Promise<CloudDnsDestination> {
  async function serverDestination(id: string, snapshot: DeploymentMeta = {}): Promise<CloudDnsDestination> {
    const { server, workspace } = await workspaceForServer(organizationId, id);
    assertServerWorkspaceMatchesDeployment(workspace?.id ?? null, snapshot);
    if (workspace) return { kind: "managed", workspaceId: workspace.id };
    await assertServerExecutionTarget(server);
    return { kind: "connected", server };
  }

  if (serverId) {
    return serverDestination(serverId, { managedWorkspaceId: project?.workspaceId ?? undefined });
  }

  if (project) {
    const release = await findActiveDeployment(project);
    if (project.activeDeploymentId && !release)
      throw new AppError("The active deployment could not be resolved for this project's DNS.", 409, "CLOUD_DOMAIN_SERVER_REQUIRED");
    const target = release?.meta as DeploymentMeta | null;
    if (target?.serverId) {
      return serverDestination(target.serverId, target);
    }
    if (target?.managedWorkspaceId) {
      const workspace = await requireCloudWorkspace(organizationId, target.managedWorkspaceId);
      assertServerWorkspaceMatchesDeployment(workspace.id, target);
      return { kind: "managed", workspaceId: workspace.id };
    }
    if (project.workspaceId) return { kind: "managed", workspaceId: project.workspaceId };
    if (project.serverId && target?.deployTarget !== "cloud") return serverDestination(project.serverId);
  } else {
    const owner = await cloudBillingOwner(organizationId);
    if (owner.workspaceId) return { kind: "managed", workspaceId: owner.workspaceId };
  }
  throw new AppError("Choose a managed server before setting up this domain's DNS.", 409, "CLOUD_DOMAIN_SERVER_REQUIRED");
}

async function managedDnsRecords(organizationId: string, workspaceId: string, hostnames: string[]) {
  const { client } = await getNamespaceClient(organizationId, workspaceId);
  const checks = await Promise.all(hostnames.map(async (hostname): Promise<DnsRecord[]> => {
    const check = await checkCloudDomainDns(client, hostname);
    const { cname, txt } = check.requiredRecords;
    const records: DnsRecord[] = [];
    if (cname?.target) {
      const { routeHost, routeName } = dnsRecordHosts(hostname);
      records.push({ type: "CNAME", host: routeHost, name: routeName, value: cname.target });
    }
    if (txt?.value) {
      const name = normalizeName(txt.host);
      const separator = name.indexOf(".");
      const label = name.slice(0, separator);
      const parent = name.slice(separator + 1);
      // A provider can request an apex proof for a child. Accept only a DNS
      // challenge at this hostname or a parent. Apply also checks the zone.
      if (/^_[a-z0-9_-]+$/.test(label) && zoneCandidates(hostname).includes(parent)) {
        const relative = relativeSubdomain(parent);
        records.push({ type: "TXT", host: relative ? `${label}.${relative}` : label, name, value: txt.value, append: true });
      }
    }
    if (!check.verified && records.length === 0)
      throw new AppError(`Couldn't confirm the DNS records for ${hostname}. Please retry.`, 502, "CLOUD_DOMAIN_DNS_UNAVAILABLE");
    return records;
  }));
  const seen = new Set<string>();
  return checks.flat().filter((record) => {
    const key = JSON.stringify([record.type, record.name, record.value]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function recordsAfterDomainSave(domain: Domain, project: Project, organizationId: string, includeWww: boolean) {
  try {
    return await buildRecords(
      domain.hostname,
      domain.verificationToken ?? generateToken(domain.hostname),
      project,
      domain.externalIngress,
      organizationId,
      includeWww,
    );
  } catch (error) {
    observeCaughtError(error, "platform/engine/modules/domains/domain.service");
    // The domain is already saved. A missing destination must not make that
    // write appear to have failed. Explicit records reads and DNS writes still fail closed.
    return { mode: platform().target === "cloud" ? "cloud" as const : "selfhosted" as const, records: [] };
  }
}

/**
 * Resolve both addresses from one destination. An explicit deployment selection
 * wins. Otherwise use the live release, then the draft binding before first deploy.
 * Only a local target may use the controller's own public address.
 */
async function selfHostedDnsTarget(organizationId?: string, project?: Project, serverId?: string) {
  if (!serverId && project) {
    const target = project.activeDeploymentId
      ? await resolveProjectLiveDeployTarget(project)
      : readDeployMeta(project, null);
    if (target.deployTarget === "cloud" || (!target.deployTarget && project.activeDeploymentId)) return null;
    if (target.deployTarget === "server" || target.deployTarget === "cluster") {
      if (!target.serverId) return null;
      serverId = target.serverId;
    }
  }
  if (serverId && !organizationId) return null;
  const server = !organizationId ? null : serverId
    ? await requireOrgServer(serverId, organizationId)
    : await repos.server.findLocal(organizationId);
  if (server?.workspaceId) return null;
  if (server && !server.isLocal) return { server, host: server.sshHost };
  const host = localServerAddress(server) ?? await resolveInstancePublicIp().catch((error) => {
    observeCaughtError(error, "platform/engine/modules/domains/domain.service");
    return null;
  });
  return { server, host };
}

/**
 * Build the DNS records the user needs to add — with the CORRECT per-hostname
 * host (previously hard-coded to the apex `@`, so a subdomain could never
 * verify: the record was added at the apex while verify checked the subdomain).
 *
 * Cloud       → CNAME <host> → <target from Oblien>
 * Self-hosted → A / AAAA <host> → <server public addresses>
 * Both        → TXT _openship-challenge[.<sub>] → <verification hash>
 */
async function buildRecords(
  hostname: string,
  token: string,
  project?: Project,
  externalIngress = false,
  organizationId?: string,
  /** Mirror the "Include www" toggle: that toggle claims a SECOND hostname, so
   *  the panel must show ITS record too. Without this the user turned www on and
   *  saw only the apex record, then wondered why www never resolved. */
  includeWww = false,
  /** Explicit pre-deploy target. Existing domain rows resolve through project. */
  targetServerId?: string,
): Promise<{ mode: "cloud" | "selfhosted" | "external"; records: DnsRecord[] }> {
  const wwwHostname = includeWww ? wwwSiblingHostname(hostname) : null;
  const { target } = platform();

  const { routeHost, routeName, txtHost, txtName } = dnsRecordHosts(hostname);
  const destination = target === "cloud" && organizationId && !externalIngress
    ? await resolveCloudDnsDestination(organizationId, project, targetServerId)
    : undefined;

  if (target === "cloud" && destination?.kind !== "connected") {
    const txt: DnsRecord = { type: "TXT", host: txtHost, name: txtName, value: token };
    const hostnames = wwwHostname ? [hostname, wwwHostname] : [hostname];
    if (externalIngress) {
      return { mode: "external", records: organizationId
        ? hostnames.map(host => organizationDomainProof(host, organizationId))
        : [txt] };
    }
    if (organizationId && destination?.kind === "managed") {
      try {
        return { mode: "cloud", records: await managedDnsRecords(organizationId, destination.workspaceId, hostnames) };
      } catch (error) {
        observeCaughtError(error, "platform/engine/modules/domains/domain.service");
        throw new AppError(`Couldn't check the DNS records for ${hostname}. Please retry.`, 502, "CLOUD_DOMAIN_DNS_UNAVAILABLE");
      }
    }
    let cnameTarget: string | null = null;
    try {
      const cloud = platform().routing as CloudInfraProvider;
      const result = await cloud.verifyDomain(hostname);
      cnameTarget = result.requiredRecords.cname.target;
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/domain.service");
      /* Oblien unreachable */
    }

    const records: DnsRecord[] = [
      { type: "CNAME", host: routeHost, name: routeName, value: cnameTarget ?? "" },
      txt,
    ];
    if (wwwHostname) {
      // The www sibling is its OWN hostname, so it needs its own CNAME + the
      // ownership TXT for that name — the shared edge verifies each separately.
      const www = dnsRecordHosts(wwwHostname);
      records.push({
        type: "CNAME",
        host: www.routeHost,
        name: www.routeName,
        value: cnameTarget ?? "",
      });
      records.push({
        type: "TXT",
        host: www.txtHost,
        name: www.txtName,
        value: generateToken(wwwHostname),
      });
    }
    return { mode: "cloud", records };
  }

  // ── Self-hosted ──
  // The serving box handles TLS. On SaaS, verify hostname ownership separately.
  if (externalIngress) {
    // DNS points at the operator's own edge (Cloudflare/LB), not this box —
    // there's nothing for us to hand them.
    return { mode: "external", records: [] };
  }
  const connected = destination?.kind === "connected";
  const edge = connected
    ? { server: destination.server, host: destination.server.sshHost }
    : await selfHostedDnsTarget(organizationId, project, targetServerId);
  const serverIp = edge?.host;
  const ipv6 = edge?.server ? await resolveDomainEdgeIpv6(edge.server, serverIp) : null;
  // A connected server's SSH address may be private or a hostname for a tunnel.
  const ipv4 =
    serverIp && ipAddressVersion(serverIp) === 4 && !isLoopbackHost(serverIp) &&
    (!connected || !isPrivateIp(serverIp))
      ? serverIp
      : null;

  const records: DnsRecord[] = [];
  for (const name of wwwHostname ? [hostname, wwwHostname] : [hostname]) {
    const { routeHost, routeName } = dnsRecordHosts(name);
    // Keep the placeholder for installations where neither address is known.
    if (ipv4 || !ipv6)
      records.push({ type: "A", host: routeHost, name: routeName, value: ipv4 ?? "" });
    if (ipv6)
      records.push({ type: "AAAA", host: routeHost, name: routeName, value: ipv6 });
    // A SaaS SSH connection is not proof of ownership of a public hostname.
    if (connected && organizationId) records.push(organizationDomainProof(name, organizationId));
  }

  return { mode: "selfhosted", records };
}
