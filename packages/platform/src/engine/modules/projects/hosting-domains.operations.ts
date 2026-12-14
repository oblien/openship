import {
  availableHostingHostname,
  releaseDomains,
  requireRoutingDnsAccess,
  reviewHostingDomain,
} from "./hosting-domain-access";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import {
  AppError,
  ValidationError,
  isValidCustomHostname,
  isWildcardHostname,
  normalizeCustomHostname,
  safeErrorMessage,
  matchingManagedDestination,
} from "@repo/core";
import { repos } from "@repo/db";
import type { HostingDomainDns, ProjectRoutingSchemas } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import type { ResourceServices } from "../../../resource-operations";
import { findActiveDeployment } from "../../lib/active-deployment";
import { assertResourceInOrg } from "../../lib/resource-access";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { updateHostingRoutes } from "./hosting-routes";
import { projectDeliveryTopology } from "./project-delivery";
import type { DeploymentConfigSnapshot, HostingDomainSetup } from "../deployments/build.service";
import { hostingDns, releaseHostingDns } from "../dns/hosting-domain-dns";

type Operations = Pick<
  typeof ProjectRoutingSchemas,
  | "updateHostingRoutes"
  | "getDeliveryTopology"
  | "getHostingDomains"
  | "setHostingPrimaryDomain"
  | "attachHostingDomain"
  | "detachHostingDomain"
  | "getHostingDomainDns"
  | "configureHostingDomainDns"
  | "retryHostingDomainVerification"
>;

async function liveDomainContext(ctx: ExecutionContext, id: string) {
  const project = await repos.project.findById(id);
  assertResourceInOrg(project, "Project", ctx.organizationId, id);
  if (project.deletionInProgress)
    throw new AppError("Project cleanup is pending.", 409, "PROJECT_DELETION_PENDING");
  const active = await findActiveDeployment(project);
  const meta = active?.meta as DeploymentConfigSnapshot | null;
  const dest = matchingManagedDestination(project, meta);
  if (!active || !meta || !dest)
    throw new AppError(
      "This release does not support hosted custom domains.",
      409,
      "HOSTING_DOMAINS_UNAVAILABLE",
    );
  const urls = managedReleaseUrls(active);
  const access = await releaseDomains(ctx.organizationId, id, dest, urls?.providerUrl);
  return { active, urls, ...access, dest, project, meta, setup: access.hosting.setup?.(meta) };
}

async function dns(
  ctx: ExecutionContext,
  id: string,
  hostname: string,
  create: boolean,
  proxied = false,
): Promise<HostingDomainDns> {
  const { adapter, active, urls, dest, hosting } = await liveDomainContext(ctx, id);
  if (hosting.dns === "provider")
    throw new AppError(
      "This hosting provider automatically manages DNS.",
      409,
      "WORKER_DOMAIN_DNS",
    );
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
  if (
    create &&
    !site.pending &&
    result.state === "configured" &&
    active &&
    urls &&
    urls.primaryUrl === urls.providerUrl &&
    hosting.primary([hostname])
  ) {
    await repos.deployment.setHostedPrimaryHostname(
      active.id,
      id,
      ctx.organizationId,
      dest.provider,
      urls.providerUrl,
      hostname,
    );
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
    phase: setup.phase,
    hostnames: setup.routes.map((route) => route.hostname),
    ...(setup.access && { defaultAddressEnabled: setup.access.enabled }),
    ...(setup.removeDefaultAfter && { removeDefaultAfter: setup.removeDefaultAfter }),
    ...(setup.events && { events: setup.events }),
    ...(setup.phase === "failed" && setup.detail && { detail: safeErrorMessage(setup.detail) }),
    ...(setup.validationRecords?.length && { validationRecords: setup.validationRecords }),
  };
}

async function enqueueSetup(
  ctx: ExecutionContext,
  id: string,
  live: DomainContext,
  site: Site,
  next: HostingDomainSetup,
) {
  const { active, urls, project } = live;
  if (!active || !urls || project.disabledAt || project.lifecycleOperation)
    throw new AppError("Finish the current project operation before changing a domain.", 409);
  const stored = await repos.deployment.updateHostingDomainSetup(
    active.id,
    id,
    ctx.organizationId,
    urls.providerUrl,
    next,
    undefined,
    true,
  );
  if (!stored) throw new AppError("The active release changed. Refresh and try again.", 409);
  const { startHostingDomainVerification } = await import("./hosting-domain-verification");
  startHostingDomainVerification(id, active.id);
  return { ...site, verification: verificationState(next) };
}

function defaultReplacement(hosting: DomainContext["hosting"], setup: HostingDomainSetup) {
  if (
    hosting.dns !== "connected" ||
    setup.access ||
    setup.preservePrimary ||
    setup.phase === "failed"
  )
    return;
  return hosting.primary(setup.routes.filter((r) => r.dnsCredentialId).map((r) => r.hostname));
}

async function defaultRoute(
  ctx: ExecutionContext,
  id: string,
  live: DomainContext,
  site: Site,
  enabled: boolean,
) {
  const { active, urls, setup, hosting } = live;
  if (hosting.dns !== "connected" || !active || !urls)
    throw new AppError("Refresh the active project before changing its default address.", 409);
  const primary =
    urls.primaryUrl !== urls.providerUrl ? new URL(urls.primaryUrl).hostname : undefined;
  let result;
  if (setup && setup.phase !== "failed") {
    // Keep the existing worker and its lease. It reads this intent again under
    // the project lock after certificate issuance and successful DNS cutover.
    const candidate = defaultReplacement(hosting, setup);
    if (enabled || primary || !candidate)
      throw new AppError("Wait for the current domain change to finish.", 409);
    const next = { ...setup, removeDefaultAfter: candidate };
    if (
      !(await repos.deployment.updateHostingDomainSetup(
        active.id,
        id,
        ctx.organizationId,
        urls.providerUrl,
        next,
      ))
    )
      throw new AppError("Routing changed. Refresh the project and try again.", 409);
    result = { ...site, verification: verificationState(next) };
  } else {
    if (
      site.pending ||
      !!("defaultAddressDisabled" in site && site.defaultAddressDisabled) !== enabled ||
      (setup && !setup.access)
    )
      throw new AppError(
        "Finish the current domain change before changing the default route.",
        409,
      );
    if (!enabled) {
      if (!primary || !site.aliases.includes(primary) || !hosting.primary([primary]))
        throw new AppError("Connect a shared custom domain and set it as primary first.", 409);
      const dns = await hostingDns(ctx.organizationId, id, site, primary, false, false);
      if (dns.state === "missing" || dns.state === "conflict")
        throw new AppError(
          "Check the primary domain's DNS before removing the default route.",
          409,
        );
    }
    result = await enqueueSetup(ctx, id, live, site, {
      phase: "edge",
      routes: [{ hostname: site.domain }],
      access: { enabled, revision: site.revision, primary },
    });
  }
  record(ctx, id, site.domain, enabled ? "hostingDomain.restore" : "hostingDomain.detach");
  return { ...result, ...(primary && { primaryHostname: primary }) };
}

export const hostingDomainOperations: ResourceServices<Operations> = {
  updateHostingRoutes,
  getDeliveryTopology(ctx, id) {
    return projectDeliveryTopology(ctx.organizationId, id);
  },
  async getHostingDomains(ctx, id) {
    const { adapter, urls, setup, hosting } = await liveDomainContext(ctx, id);
    const replacementHostname =
      setup && urls?.primaryUrl === urls?.providerUrl
        ? defaultReplacement(hosting, setup)
        : undefined;
    return {
      ...(await adapter()),
      ...(urls &&
        urls.primaryUrl !== urls.providerUrl && {
          primaryHostname: new URL(urls.primaryUrl).hostname,
        }),
      ...(setup && { verification: { ...verificationState(setup), replacementHostname } }),
    };
  },
  retryHostingDomainVerification(ctx, id, { hostname }) {
    return withProjectRuntimeLock(id, async () => {
      const { active, urls, adapter, project, setup } = await liveDomainContext(ctx, id);
      if (project.disabledAt || project.lifecycleOperation)
        throw new AppError("Finish the current project operation before retrying a domain.", 409);
      if (!active || !urls || !setup || !setup.routes.some((route) => route.hostname === hostname))
        throw new AppError(
          "The domain verification has changed. Refresh the domain list.",
          409,
          "HOSTING_DOMAIN_CHANGED",
        );
      if (setup.routes.some((route) => route.dnsCredentialId)) await requireRoutingDnsAccess(ctx);
      const phase =
        setup.phase === "failed" ? (setup.access ? "edge" : "certificate") : setup.phase;
      if (setup.phase === "failed") {
        const access = setup.access && { ...setup.access, revision: (await adapter()).revision };
        if (
          !(await repos.deployment.updateHostingDomainSetup(
            active.id,
            id,
            ctx.organizationId,
            urls.providerUrl,
            {
              phase,
              access,
              routes: setup.routes,
              preservePrimary: setup.preservePrimary,
              removeDefaultAfter: setup.removeDefaultAfter,
            },
          ))
        )
          throw new AppError("The active release changed. Refresh and try again.", 409);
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
      const { adapter, active, urls, dest, setup, hosting } = live;
      if (
        hosting.dns === "connected" &&
        urls &&
        normalizeCustomHostname(input.hostname) === new URL(urls.providerUrl).hostname
      ) {
        const site = await adapter();
        if (
          input.dnsCredentialId ||
          input.replacement ||
          input.certificateRef ||
          site.revision !== input.revision
        )
          throw new AppError("Refresh the domain list before restoring the default route.", 409);
        return defaultRoute(ctx, id, live, site, true);
      }
      if (input.dnsCredentialId) await requireRoutingDnsAccess(ctx);
      if (input.certificateRef && input.dnsCredentialId)
        throw new ValidationError("Choose automatic DNS or an existing certificate.");
      const route = await reviewHostingDomain(ctx.organizationId, id, dest, input);
      const { hostname } = route;
      if (
        setup &&
        (setup.phase !== "failed" || setup.routes.some((route) => route.hostname !== hostname))
      )
        throw new AppError("Finish the current domain setup before adding another hostname.", 409);
      if (hosting.dns === "connected" && !input.certificateRef) {
        const site = await adapter();
        if (
          !urls ||
          site.pending ||
          site.revision !== input.revision ||
          site.aliases.includes(hostname)
        )
          throw new AppError(
            "The domain list changed. Refresh and try again.",
            409,
            "HOSTING_DOMAIN_CHANGED",
          );
        const result = await enqueueSetup(ctx, id, live, site, {
          phase: "certificate",
          routes: [route],
          preservePrimary: urls.primaryUrl !== urls.providerUrl,
        });
        record(ctx, id, hostname, "hostingDomain.attach");
        return result;
      }
      const result = await adapter({
        hostnames: [hostname],
        revision: input.revision,
        certificateRef: input.certificateRef,
      });
      if (
        hosting.dns === "provider" &&
        active &&
        urls &&
        urls.primaryUrl === urls.providerUrl &&
        !result.pending &&
        result.aliases.includes(hostname)
      )
        await repos.deployment.setHostedPrimaryHostname(
          active.id,
          id,
          ctx.organizationId,
          dest.provider,
          urls.providerUrl,
          hostname,
        );
      record(ctx, id, hostname, "hostingDomain.attach");
      return result;
    });
  },
  setHostingPrimaryDomain(ctx, id, input) {
    return withProjectRuntimeLock(id, async () => {
      const { adapter, active, urls, dest, setup, hosting } = await liveDomainContext(ctx, id);
      const site = await adapter();
      const hostname = normalizeCustomHostname(input.hostname);
      const providerAddress = hostname === site.domain;
      if (
        !active ||
        !urls ||
        site.pending ||
        site.revision !== input.revision ||
        (setup && (setup.phase !== "failed" || setup.routes.some((r) => r.hostname === hostname)))
      )
        throw new AppError(
          "The domain list changed. Refresh and try again.",
          409,
          "HOSTING_DOMAIN_CHANGED",
        );
      if (providerAddress) {
        if ("defaultAddressDisabled" in site && site.defaultAddressDisabled)
          throw new AppError("Enable the default address before making it primary.", 409);
      } else {
        if (
          !site.aliases.includes(hostname) ||
          (hosting.dns === "connected" && !hosting.primary([hostname]))
        )
          throw new AppError("Choose an active shared domain for this project.", 409);
        await availableHostingHostname(id, hostname);
        if (hosting.dns === "connected") {
          const dns = await hostingDns(ctx.organizationId, id, site, hostname, false, false);
          if (dns.state === "missing" || dns.state === "conflict")
            throw new AppError(
              "Point this domain to the distribution before making it primary.",
              409,
            );
        }
      }
      const primary = providerAddress ? null : hostname;
      const previous =
        urls.primaryUrl === urls.providerUrl ? null : new URL(urls.primaryUrl).hostname;
      if (
        !(await repos.deployment.setHostedPrimaryHostname(
          active.id,
          id,
          ctx.organizationId,
          dest.provider,
          urls.providerUrl,
          primary,
          previous,
        ))
      )
        throw new AppError("The active address changed. Refresh and try again.", 409);
      record(ctx, id, hostname, "hostingDomain.setPrimary");
      return { ...site, ...(primary && { primaryHostname: primary }) };
    });
  },
  detachHostingDomain(ctx, id, input) {
    return withProjectRuntimeLock(id, async () => {
      const live = await liveDomainContext(ctx, id);
      const { adapter, dest, active, urls, setup, project, hosting } = live;
      if (!active || !urls || project.disabledAt || project.lifecycleOperation)
        throw new AppError("Wait for the current project operation to finish.", 409);
      const hostname = normalizeCustomHostname(input.hostname);
      const site = await adapter();
      if (site.revision !== input.revision)
        throw new AppError(
          "The domain list changed. Refresh and try again.",
          409,
          "HOSTING_DOMAIN_CHANGED",
        );
      if (hostname === site.domain) return defaultRoute(ctx, id, live, site, false);
      const primary = urls.primaryUrl === "https://" + hostname;
      const pending = setup?.routes.some((route) => route.hostname === hostname);
      const attached = site.aliases.includes(hostname);
      if (!pending && !attached)
        throw new AppError(
          "The domain list changed. Refresh and try again.",
          409,
          "HOSTING_DOMAIN_CHANGED",
        );
      let result;
      let next: string | null = null;
      if (hosting.dns === "connected") {
        if (hosting.dedicated(hostname, live.meta))
          throw new AppError("Move this hostname off its dedicated service route first.", 409);
        if (setup && !pending && setup.phase !== "failed")
          throw new AppError("Wait for the current domain setup to finish.", 409);
        if (primary && "defaultAddressDisabled" in site && site.defaultAddressDisabled)
          throw new AppError(
            "Choose another primary domain or restore the default address first.",
            409,
          );
        if (attached) {
          if (site.pending)
            throw new AppError(
              "Wait for the hosting provider to finish updating this domain.",
              409,
            );
          await requireRoutingDnsAccess(ctx);
          result = await adapter({
            hostnames: [hostname],
            revision: site.revision,
            beforeDetach: () =>
              releaseHostingDns(ctx.organizationId, id, site.domain, [hostname], hostname),
          });
          await repos.domain.forgetHostedDnsRecord(ctx.organizationId, id, site.domain, hostname);
        } else result = site;
        if (pending && setup) {
          const routes = setup.routes.filter((route) => route.hostname !== hostname);
          const remaining = routes.length
            ? {
                ...setup,
                routes,
                lease: undefined,
                removeDefaultAfter: undefined,
                validationRecords: setup.validationRecords?.filter((r) => r.hostname !== hostname),
              }
            : null;
          // Invalidate the old lease before letting any verifier write again.
          await repos.deployment.updateHostingDomainSetup(
            active.id,
            id,
            ctx.organizationId,
            urls.providerUrl,
            remaining,
          );
          if (remaining && remaining.phase !== "failed") {
            const { startHostingDomainVerification } =
              await import("./hosting-domain-verification");
            startHostingDomainVerification(id, active.id);
          }
          if (remaining) result = { ...result, verification: verificationState(remaining) };
        }
      } else {
        await live.detach(hostname);
        next = site.aliases.find((alias) => alias !== hostname) ?? null;
        result = await adapter();
      }
      if (
        primary &&
        !(await repos.deployment.setHostedPrimaryHostname(
          active.id,
          id,
          ctx.organizationId,
          dest.provider,
          urls.providerUrl,
          next,
          hostname,
        ))
      )
        throw new AppError("The primary address changed. Refresh the project.", 409);
      record(ctx, id, hostname, "hostingDomain.detach");
      const current = primary
        ? next
        : urls.primaryUrl !== urls.providerUrl
          ? new URL(urls.primaryUrl).hostname
          : null;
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
