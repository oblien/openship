import { diagnostics } from "@repo/core/diagnostics";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import {
  AppError,
  ValidationError,
  awsComposePrimaryDomain,
  awsComposeRoutes,
  isValidCustomHostname,
  isWildcardHostname,
  normalizeCustomHostname,
  projectDomainCapabilities,
  safeErrorMessage,
  managedDestination, sameManagedDestination,
  cloudflareDnsEnabled,
  type ManagedDestination,
} from "@repo/core";
import { repos } from "@repo/db";
import type { DeploymentHostingDomain, HostingDomainSetupPhase, HostingDomainDns, HostingValidationRecord, ProjectRoutingSchemas } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import type { ResourceServices } from "../../../resource-operations";
import { findActiveDeployment } from "../../lib/active-deployment";
import { assertResourceInOrg } from "../../lib/resource-access";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { getRoutingBaseDomain, resolveManagedHostname } from "../../lib/routing-domains";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { updateAwsComposeRoutes } from "./aws-compose-routing";
import { projectDeliveryTopology } from "./project-delivery";
import { setTimeout as delay } from "node:timers/promises";
import type { SiteDomainChange } from "@repo/adapters/compute";
import type { DeploymentConfigSnapshot, HostingDomainSetup } from "../deployments/build.service";
import { hostingDns, releaseHostingDns, publishCertificateProof, validateHostingDnsRoute } from "../dns/hosting-domain-dns";

type Operations = Pick<
  typeof ProjectRoutingSchemas,
  "updateAwsComposeRoutes" | "getDeliveryTopology" | "getHostingDomains" | "setHostingPrimaryDomain" | "attachHostingDomain" | "detachHostingDomain" | "getHostingDomainDns" | "configureHostingDomainDns" | "retryHostingDomainVerification"
>;

async function liveDomainContext(ctx: ExecutionContext, id: string) {
  const project = await repos.project.findById(id);
  assertResourceInOrg(project, "Project", ctx.organizationId, id);
  if (project.deletionInProgress)
    throw new AppError("Project cleanup is pending.", 409, "PROJECT_DELETION_PENDING");
  const active = await findActiveDeployment(project);
  const meta = active?.meta as DeploymentConfigSnapshot | null;
  const dest = meta && managedDestination(meta);
  const saved = managedDestination(project);
  if (!dest || !saved || meta?.deployTarget !== dest.provider || !sameManagedDestination(dest, saved))
    throw new AppError("This release does not support hosted custom domains.", 409, "HOSTING_DOMAINS_UNAVAILABLE");
  const urls = managedReleaseUrls(active);
  const adapter = await releaseDomains(ctx.organizationId, id, dest, urls?.providerUrl);
  return { active, urls, adapter, dest, project, setup: meta?.awsPublication?.domainSetup };
}

export async function releaseDomains(org: string, id: string, destination: ManagedDestination, url?: string | null) {
  const worker = destination.provider === "cloudflare";
  if (!url || !URL.canParse(url) || !projectDomainCapabilities(worker
    ? { cloudflareRelease: destination, providerUrl: url }
    : { awsRelease: destination, providerUrl: url }).customDomains)
    throw new AppError(
      "This release does not support hosted custom domains.",
      409,
      "HOSTING_DOMAINS_UNAVAILABLE",
    );
  const { capabilities, record: connection } = await resolveCloudAccount(
    org,
    destination.credentialId,
    destination.region,
  );
  const adapter = capabilities.hostingDomains;
  if (!adapter || capabilities.provider !== destination.provider)
    throw new AppError(
      "The hosting account cannot manage domains.",
      409,
      "HOSTING_DOMAINS_UNAVAILABLE",
    );
  const hostname = new URL(url).hostname;
  return async (change?: SiteDomainChange) => {
    if (worker && change && (!cloudflareDnsEnabled(connection.publicFields) || change.certificateRef))
      throw new AppError("Enable DNS on the Workers account. Cloudflare manages the certificate.", 409, "WORKER_DOMAIN_ACCESS");
    try {
      return await adapter(id, hostname, change);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(safeErrorMessage(error), 502, "HOSTING_DOMAIN_PROVIDER_ERROR");
    }
  };
}

export async function availableHostingHostname(id: string, name: string) {
  const hostname = normalizeCustomHostname(name);
  if (
    !isValidCustomHostname(hostname) ||
    isWildcardHostname(hostname) ||
    hostname === getRoutingBaseDomain().toLowerCase() ||
    resolveManagedHostname(hostname).isManaged
  )
    throw new AppError("Enter a public custom hostname.", 400, "INVALID_HOSTNAME");
  const claimed = await repos.domain.findByHostname(hostname);
  if (claimed && claimed.projectId !== id)
    throw new AppError("This hostname is already in use.", 409, "DOMAIN_IN_USE");
  return hostname;
}

/** Deployment and live edits grant the same, narrowly scoped DNS access. */
export async function requireRoutingDnsAccess(ctx: ExecutionContext) {
  const { requireOrganizationAdmin } = await import("../../lib/organization-authorization");
  const { authorization } = await import("../../lib/authorization");
  await authorization.authorize({ ...ctx, scopeMode: "fixed" }, { resourceType: "settings", resourceId: "*", action: "admin" });
  await requireOrganizationAdmin(ctx);
}

export async function reviewHostingDomain(
  org: string, projectId: string, worker: boolean, input: DeploymentHostingDomain,
): Promise<DeploymentHostingDomain> {
  const hostname = await availableHostingHostname(projectId, input.hostname);
  const { dnsCredentialId, replacement } = input;
  if (worker && (dnsCredentialId || replacement))
    throw new ValidationError("Worker custom domains use the Cloudflare hosting account.");
  if (replacement && !dnsCredentialId)
    throw new ValidationError("A DNS replacement must include the reviewed connection.");
  if (dnsCredentialId)
    await validateHostingDnsRoute(org, projectId, hostname, dnsCredentialId, replacement);
  return { hostname, ...(dnsCredentialId && { dnsCredentialId }), ...(replacement && { replacement }) };
}

/** The settings form pins the displayed revision. The background worker reads
 * the current distribution and reacquires the project lock for each mutation. */
export async function attachReleaseDomains(
  id: string,
  adapter: Awaited<ReturnType<typeof releaseDomains>>,
  input: Omit<SiteDomainChange, "revision"> & { revision?: string },
  waitForExisting?: (site: Awaited<ReturnType<typeof adapter>>) => Promise<Awaited<ReturnType<typeof adapter>>>,
) {
  const hostnames = await Promise.all(input.hostnames.map(name => availableHostingHostname(id, name)));
  if (input.revision) return adapter({ ...input, hostnames, revision: input.revision });
  let site = await adapter();
  if (site.pending && waitForExisting) site = await waitForExisting(site);
  if (hostnames.every(hostname => site.aliases.includes(hostname))) return site;
  return adapter({ ...input, hostnames, revision: site.revision });
}

/** One viewer certificate and one distribution change cover the whole release.
 * Traffic records are cut over independently after the aliases become active. */
export function releaseDomainValidation(
  org: string, routes: DeploymentHostingDomain[], log: (message: string) => void,
  manualValidation?: (record: HostingValidationRecord) => Promise<void>,
) {
  const byHost = new Map(routes.map(route => [route.hostname, route]));
  return async (host: string, name: string, value: string) => {
    const route = byHost.get(host);
    if (!route) throw new Error("The certificate requested a hostname outside this deployment.");
    if (!route.dnsCredentialId) {
      await manualValidation?.({ hostname: host, name, value });
      log(`To validate ${host}, add the CNAME ${name} pointing to ${value} at your DNS provider.`);
      return;
    }
    await publishCertificateProof(org, host, route.dnsCredentialId, name, value);
    log(`DNS validation published for ${host}. Waiting for AWS to issue its certificate.`);
  };
}

export async function configureReleaseDomains(
  org: string, id: string, adapter: Awaited<ReturnType<typeof releaseDomains>>,
  routes: DeploymentHostingDomain[], jobSignal: AbortSignal, log: (message: string) => void,
  measureCertificate?: (durationMs: number) => void,
  background?: {
    withMutation: NonNullable<SiteDomainChange["withMutation"]>;
    phase: (phase: Exclude<HostingDomainSetupPhase, "failed">, detail?: string) => Promise<void>;
    manualValidation: (record: HostingValidationRecord) => Promise<void>;
  },
) {
  if (!routes.length) return { configured: [], failures: [], failedHostnames: [] };
  const byHostname = new Map(routes.map(route => [route.hostname, route]));
  const hostnames = [...byHostname.keys()];
  const automatic = routes.some(route => route.dnsCredentialId);
  const signal = AbortSignal.any([jobSignal, AbortSignal.timeout(15 * 60_000)]);
  log(`Preparing HTTPS for ${hostnames.join(", ")}`);
  const write = releaseDomainValidation(org, routes, log, background?.manualValidation);
  async function waitForEdge(site: Awaited<ReturnType<typeof adapter>>) {
    if (!site.pending) return site;
    await background?.phase("edge");
    const started = Date.now();
    let lastReport = -Infinity;
    while (site.pending) {
      if (Date.now() - lastReport >= 30_000) {
        const status = `CloudFront · InProgress · ${Math.round((Date.now() - started) / 1000)}s`;
        log(`${status} activating custom domains · ${site.consoleUrl}`);
        await background?.phase("edge", status);
        lastReport = Date.now();
      }
      await delay(5000, undefined, { signal });
      site = await adapter();
    }
    return site;
  }
  let site = await attachReleaseDomains(id, adapter, {
    hostnames,
    ...(background && { withMutation: background.withMutation }),
    validation: automatic || background ? {
      signal,
      write: (...args) => background ? background.withMutation(() => write(...args)) : write(...args),
      progress: async message => {
        log(message);
        if (background) await background.phase("certificate", message);
      },
      measureCertificate,
    } : undefined,
  }, background && (async existing => {
    const ready = await waitForEdge(existing);
    await background.phase("certificate");
    return ready;
  }));
  if (automatic || background) {
    site = await waitForEdge(site);
    if (automatic) await background?.phase("dns");
  }
  const failedHostnames: string[] = [];
  const failures: string[] = [];
  const configured: string[] = [];
  async function cutover() {
    // Edge polling runs without the project lock. Recheck once under the lock
    // so a concurrent distribution edit cannot send DNS to an unready alias.
    const live = background && automatic ? await adapter() : site;
    if (automatic && (live.pending || live.domain !== site.domain))
      throw new AppError("CloudFront changed before DNS was configured. Retry verification.", 409, "HOSTING_DOMAIN_CHANGED");
    for (const route of routes) {
      signal.throwIfAborted();
      try {
        if (!live.aliases.includes(route.hostname)) throw new Error("The hostname is no longer on this distribution.");
        if (route.dnsCredentialId) {
          if (background) await availableHostingHostname(id, route.hostname);
          await hostingDns(org, id, live, route.hostname, true, false, route.dnsCredentialId, route.replacement);
          configured.push(route.hostname);
          log(`DNS configured for https://${route.hostname}. DNS resolvers may still have a cached answer.`);
        } else {
          log(`Custom domain attached: ${route.hostname}. Check its DNS record in Domains & Routes.`);
        }
      } catch (error) {
        diagnostics.warn("project-routing", "A domain could not complete DNS cutover.");
        failedHostnames.push(route.hostname);
        failures.push(`${route.hostname}: ${safeErrorMessage(error)}`);
      }
    }
  }
  if (background && automatic) await background.withMutation(cutover);
  else await cutover();
  return { configured, failures, failedHostnames };
}

async function dns(
  ctx: ExecutionContext,
  id: string,
  hostname: string,
  create: boolean,
  proxied = false,
): Promise<HostingDomainDns> {
  const { adapter, active, urls, dest } = await liveDomainContext(ctx, id);
  if (dest.provider === "cloudflare")
    throw new AppError("Cloudflare automatically manages Worker DNS.", 409, "WORKER_DOMAIN_DNS");
  const site = await adapter();
  if (
    !site.aliases.includes(hostname) ||
    !isValidCustomHostname(hostname) ||
    isWildcardHostname(hostname)
  )
    throw new AppError(
      "Select a hostname attached to this distribution.",
      409,
      "HOSTING_DOMAIN_REQUIRED",
    );
  const result = await hostingDns(ctx.organizationId, id, site, hostname, create, proxied);
  if (create && !site.pending && result.state === "configured" && active && urls && urls.primaryUrl === urls.providerUrl &&
      awsComposePrimaryDomain(dest.compose, [hostname])) {
    await repos.deployment.setHostedPrimaryHostname(active.id, id, ctx.organizationId, dest.provider, urls.providerUrl, hostname);
  }
  return result;
}

function record(ctx: ExecutionContext, id: string, hostname: string, operation: string) {
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "project:write",
    resourceType: "project",
    resourceId: id,
    after: { operation, hostname },
  });
}

type DomainContext = Awaited<ReturnType<typeof liveDomainContext>>;
type Site = Awaited<ReturnType<DomainContext["adapter"]>>;

function verificationState(setup: HostingDomainSetup) {
  return {
    phase: setup.phase, hostnames: setup.routes.map(route => route.hostname),
    ...(setup.access && { defaultAddressEnabled: setup.access.enabled }),
    ...(setup.removeDefaultAfter && { removeDefaultAfter: setup.removeDefaultAfter }),
    ...(setup.events && { events: setup.events }),
    ...(setup.phase === "failed" && setup.detail && { detail: safeErrorMessage(setup.detail) }),
    ...(setup.validationRecords?.length && { validationRecords: setup.validationRecords }),
  };
}

async function enqueueSetup(ctx: ExecutionContext, id: string, live: DomainContext, site: Site, next: HostingDomainSetup) {
  const { active, urls, project } = live;
  if (!active || !urls || project.disabledAt || project.lifecycleOperation)
    throw new AppError("Finish the current project operation before changing a domain.", 409);
  const stored = await repos.deployment.updateHostingDomainSetup(
    active.id, id, ctx.organizationId, urls.providerUrl, next, undefined, true,
  );
  if (!stored) throw new AppError("The active release changed. Refresh and try again.", 409);
  const { startHostingDomainVerification } = await import("./hosting-domain-verification");
  startHostingDomainVerification(id, active.id);
  return { ...site, verification: verificationState(next) };
}

function defaultReplacement(active: DomainContext["active"], setup: HostingDomainSetup) {
  if (!active || setup.access || setup.preservePrimary || setup.phase === "failed") return;
  const plan = (active.meta as DeploymentConfigSnapshot).awsRelease?.compose;
  return awsComposePrimaryDomain(plan, setup.routes.filter(r => r.dnsCredentialId).map(r => r.hostname));
}

async function defaultRoute(ctx: ExecutionContext, id: string, live: DomainContext, site: Site, enabled: boolean) {
  const { active, urls, setup, dest } = live;
  if (dest.provider !== "aws" || !active || !urls)
    throw new AppError("Refresh the active project before changing its default address.", 409);
  const primary = urls.primaryUrl !== urls.providerUrl ? new URL(urls.primaryUrl).hostname : undefined;
  const plan = (active.meta as DeploymentConfigSnapshot).awsRelease?.compose;
  let result;
  if (setup && setup.phase !== "failed") {
    // Keep the existing worker and its lease. It reads this intent again under
    // the project lock after certificate issuance and successful DNS cutover.
    const candidate = defaultReplacement(active, setup);
    if (enabled || primary || !candidate)
      throw new AppError("Wait for the current domain change to finish.", 409);
    const next = { ...setup, removeDefaultAfter: candidate };
    if (!await repos.deployment.updateHostingDomainSetup(active.id, id, ctx.organizationId, urls.providerUrl, next))
      throw new AppError("Routing changed. Refresh the project and try again.", 409);
    result = { ...site, verification: verificationState(next) };
  } else {
    if (site.pending || !!("defaultAddressDisabled" in site && site.defaultAddressDisabled) !== enabled || (setup && !setup.access))
      throw new AppError("Finish the current domain change before changing the default route.", 409);
    if (!enabled) {
      if (!primary || !site.aliases.includes(primary) || !awsComposePrimaryDomain(plan, [primary]))
        throw new AppError("Connect a shared custom domain and set it as primary first.", 409);
      const dns = await hostingDns(ctx.organizationId, id, site, primary, false, false);
      if (dns.state === "missing" || dns.state === "conflict")
        throw new AppError("Check the primary domain's DNS before removing the default route.", 409);
    }
    result = await enqueueSetup(ctx, id, live, site, {
      phase: "edge", routes: [{ hostname: site.domain }], access: { enabled, revision: site.revision, primary },
    });
  }
  record(ctx, id, site.domain, enabled ? "hostingDomain.restore" : "hostingDomain.detach");
  return { ...result, ...(primary && { primaryHostname: primary }) };
}

export const hostingDomainOperations: ResourceServices<Operations> = {
  updateAwsComposeRoutes,
  getDeliveryTopology(ctx, id) { return projectDeliveryTopology(ctx.organizationId, id); },
  async getHostingDomains(ctx, id) {
    const { adapter, urls, setup, active } = await liveDomainContext(ctx, id);
    const replacementHostname = setup && urls?.primaryUrl === urls?.providerUrl
      ? defaultReplacement(active, setup) : undefined;
    return {
      ...await adapter(),
      ...(urls && urls.primaryUrl !== urls.providerUrl && { primaryHostname: new URL(urls.primaryUrl).hostname }),
      ...(setup && { verification: { ...verificationState(setup), replacementHostname } }),
    };
  },
  retryHostingDomainVerification(ctx, id, { hostname }) {
    return withProjectRuntimeLock(id, async () => {
      const { active, urls, adapter, project, setup } = await liveDomainContext(ctx, id);
      if (project.disabledAt || project.lifecycleOperation)
        throw new AppError("Finish the current project operation before retrying a domain.", 409);
      if (!active || !urls || !setup || !setup.routes.some(route => route.hostname === hostname))
        throw new AppError("The domain verification has changed. Refresh the domain list.", 409, "HOSTING_DOMAIN_CHANGED");
      if (setup.routes.some(route => route.dnsCredentialId)) await requireRoutingDnsAccess(ctx);
      const phase = setup.phase === "failed" ? (setup.access ? "edge" : "certificate") : setup.phase;
      if (setup.phase === "failed") {
        const access = setup.access && { ...setup.access, revision: (await adapter()).revision };
        if (!await repos.deployment.updateHostingDomainSetup(active.id, id, ctx.organizationId, urls.providerUrl, {
          phase, access, routes: setup.routes, preservePrimary: setup.preservePrimary, removeDefaultAfter: setup.removeDefaultAfter,
        })) throw new AppError("The active release changed. Refresh and try again.", 409);
      }
      const { startHostingDomainVerification } = await import("./hosting-domain-verification");
      startHostingDomainVerification(id, active.id);
      record(ctx, id, hostname, "hostingDomain.retryVerification");
      return { queued: true, phase };
    });
  },
  attachHostingDomain(ctx, id, input) {
    return withProjectRuntimeLock(id, async () => {
      const live = await liveDomainContext(ctx, id);
      const { adapter, active, urls, dest, setup } = live;
      if (dest.provider === "aws" && urls && normalizeCustomHostname(input.hostname) === new URL(urls.providerUrl).hostname) {
        const site = await adapter();
        if (input.dnsCredentialId || input.replacement || input.certificateRef || site.revision !== input.revision)
          throw new AppError("Refresh the domain list before restoring the default route.", 409);
        return defaultRoute(ctx, id, live, site, true);
      }
      if (input.dnsCredentialId) await requireRoutingDnsAccess(ctx);
      if (input.certificateRef && input.dnsCredentialId)
        throw new ValidationError("Choose automatic DNS or an existing certificate.");
      const route = await reviewHostingDomain(ctx.organizationId, id, dest.provider === "cloudflare", input);
      const { hostname } = route;
      if (setup && (setup.phase !== "failed" || setup.routes.some(route => route.hostname !== hostname)))
        throw new AppError("Finish the current domain setup before adding another hostname.", 409);
      if (dest.provider === "aws" && !input.certificateRef) {
        const site = await adapter();
        if (!urls || site.pending || site.revision !== input.revision || site.aliases.includes(hostname))
          throw new AppError("The domain list changed. Refresh and try again.", 409, "HOSTING_DOMAIN_CHANGED");
        const result = await enqueueSetup(ctx, id, live, site, {
          phase: "certificate", routes: [route], preservePrimary: urls.primaryUrl !== urls.providerUrl,
        });
        record(ctx, id, hostname, "hostingDomain.attach");
        return result;
      }
      const result = await adapter({ hostnames: [hostname], revision: input.revision, certificateRef: input.certificateRef });
      if (dest.provider === "cloudflare" && active && urls && urls.primaryUrl === urls.providerUrl &&
          !result.pending && result.aliases.includes(hostname))
        await repos.deployment.setHostedPrimaryHostname(active.id, id, ctx.organizationId, dest.provider, urls.providerUrl, hostname);
      record(ctx, id, hostname, "hostingDomain.attach");
      return result;
    });
  },
  setHostingPrimaryDomain(ctx, id, input) {
    return withProjectRuntimeLock(id, async () => {
      const { adapter, active, urls, dest, setup } = await liveDomainContext(ctx, id);
      const site = await adapter();
      const hostname = normalizeCustomHostname(input.hostname);
      const providerAddress = hostname === site.domain;
      if (!active || !urls || site.pending || site.revision !== input.revision ||
          (setup && (setup.phase !== "failed" || setup.routes.some(r => r.hostname === hostname))))
        throw new AppError("The domain list changed. Refresh and try again.", 409, "HOSTING_DOMAIN_CHANGED");
      if (providerAddress) {
        if ("defaultAddressDisabled" in site && site.defaultAddressDisabled)
          throw new AppError("Enable the default address before making it primary.", 409);
      } else {
        if (!site.aliases.includes(hostname) || (dest.provider === "aws" && !awsComposePrimaryDomain(dest.compose, [hostname])))
          throw new AppError("Choose an active shared domain for this project.", 409);
        await availableHostingHostname(id, hostname);
        if (dest.provider === "aws") {
          const dns = await hostingDns(ctx.organizationId, id, site, hostname, false, false);
          if (dns.state === "missing" || dns.state === "conflict")
            throw new AppError("Point this domain to the distribution before making it primary.", 409);
        }
      }
      const primary = providerAddress ? null : hostname;
      const previous = urls.primaryUrl === urls.providerUrl ? null : new URL(urls.primaryUrl).hostname;
      if (!await repos.deployment.setHostedPrimaryHostname(active.id, id, ctx.organizationId, dest.provider, urls.providerUrl, primary, previous))
        throw new AppError("The active address changed. Refresh and try again.", 409);
      record(ctx, id, hostname, "hostingDomain.setPrimary");
      return { ...site, ...(primary && { primaryHostname: primary }) };
    });
  },
  detachHostingDomain(ctx, id, input) {
    return withProjectRuntimeLock(id, async () => {
      const live = await liveDomainContext(ctx, id);
      const { adapter, dest, active, urls, setup, project } = live;
      if (!active || !urls || project.disabledAt || project.lifecycleOperation)
        throw new AppError("Wait for the current project operation to finish.", 409);
      const hostname = normalizeCustomHostname(input.hostname);
      const site = await adapter();
      if (site.revision !== input.revision)
        throw new AppError("The domain list changed. Refresh and try again.", 409, "HOSTING_DOMAIN_CHANGED");
      if (hostname === site.domain) return defaultRoute(ctx, id, live, site, false);
      const primary = urls.primaryUrl === "https://" + hostname;
      const pending = setup?.routes.some(route => route.hostname === hostname);
      const attached = site.aliases.includes(hostname);
      if (!pending && !attached)
        throw new AppError("The domain list changed. Refresh and try again.", 409, "HOSTING_DOMAIN_CHANGED");
      let result;
      let next: string | null = null;
      if (dest.provider === "aws") {
        const deployed = (active.meta as DeploymentConfigSnapshot).awsRelease?.compose;
        if ([...awsComposeRoutes(deployed), ...awsComposeRoutes(dest.compose)].some(r => r.hostnames?.includes(hostname)))
          throw new AppError("Move this hostname off its dedicated service route first.", 409);
        if (setup && !pending && setup.phase !== "failed")
          throw new AppError("Wait for the current domain setup to finish.", 409);
        if (primary && "defaultAddressDisabled" in site && site.defaultAddressDisabled)
          throw new AppError("Choose another primary domain or restore the default address first.", 409);
        if (attached) {
          if (site.pending) throw new AppError("Wait for CloudFront to finish updating this domain.", 409);
          await requireRoutingDnsAccess(ctx);
          result = await adapter({
            hostnames: [hostname], revision: site.revision,
            beforeDetach: () => releaseHostingDns(ctx.organizationId, id, site.domain, [hostname], hostname),
          });
          await repos.domain.forgetHostedDnsRecord(ctx.organizationId, id, site.domain, hostname);
        } else result = site;
        if (pending && setup) {
          const routes = setup.routes.filter(route => route.hostname !== hostname);
          const remaining = routes.length ? {
            ...setup, routes, lease: undefined, removeDefaultAfter: undefined,
            validationRecords: setup.validationRecords?.filter(r => r.hostname !== hostname),
          } : null;
          // Invalidate the old lease before letting any verifier write again.
          await repos.deployment.updateHostingDomainSetup(active.id, id, ctx.organizationId, urls.providerUrl, remaining);
          if (remaining && remaining.phase !== "failed") {
            const { startHostingDomainVerification } = await import("./hosting-domain-verification");
            startHostingDomainVerification(id, active.id);
          }
          if (remaining) result = { ...result, verification: verificationState(remaining) };
        }
      } else {
        const { capabilities, record: connection } = await resolveCloudAccount(ctx.organizationId, dest.credentialId);
        if (!capabilities.detachDomain || !cloudflareDnsEnabled(connection.publicFields))
          throw new AppError("Enable DNS on the Workers connection.", 409, "WORKER_DOMAIN_ACCESS");
        await capabilities.detachDomain(id, site.domain, hostname);
        next = site.aliases.find(alias => alias !== hostname) ?? null;
        result = await adapter();
      }
      if (primary && !await repos.deployment.setHostedPrimaryHostname(active.id, id, ctx.organizationId, dest.provider, urls.providerUrl, next, hostname))
        throw new AppError("The primary address changed. Refresh the project.", 409);
      record(ctx, id, hostname, "hostingDomain.detach");
      const current = primary ? next : urls.primaryUrl !== urls.providerUrl ? new URL(urls.primaryUrl).hostname : null;
      return { ...result, ...(current && { primaryHostname: current }) };
    });
  },
  getHostingDomainDns(ctx, id, { hostname }) {
    return dns(ctx, id, normalizeCustomHostname(hostname), false);
  },
  configureHostingDomainDns(ctx, id, { hostname, proxied }) {
    return withProjectRuntimeLock(id, async () => {
      const result = await dns(ctx, id, normalizeCustomHostname(hostname), true, proxied);
      record(ctx, id, result.hostname, "hostingDomain.configureDns");
      return result;
    });
  },
};
