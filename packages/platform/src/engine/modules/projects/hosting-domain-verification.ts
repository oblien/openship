import { randomUUID } from "node:crypto";
import { awsComposePrimaryDomain, awsComposeRoutes, mapConcurrent, safeErrorMessage } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { repos, runOutsideAdvisoryLock } from "@repo/db";
import type { DeploymentHostingDomain } from "@repo/contracts";
import {
  runOutsideProjectRuntimeLock,
  withProjectRuntimeLock,
} from "../../lib/project-runtime-lock";
import type { DeploymentConfigSnapshot, HostingDomainSetup } from "../deployments/build.service";
import { sanitizeLogText } from "../deployments/build-log-sanitize";
import { configureReleaseDomains } from "./aws/domains";
import { releaseDomains } from "./hosting-domain-access";

/** A code-only redeploy inherits unfinished routing work for the same distribution. */
export function nextDomainSetup(
  requested: DeploymentHostingDomain[],
  previous?: HostingDomainSetup,
): HostingDomainSetup | undefined {
  if (!requested.length) {
    if (!previous) return;
    const { lease: _oldWorker, ...unfinished } = previous;
    return unfinished;
  }
  const names = new Set(requested.map((route) => route.hostname));
  // A new hostname must not implicitly retry an older failed traffic change.
  const carried =
    previous && !previous.access && previous.phase !== "failed"
      ? previous.routes.filter((route) => !names.has(route.hostname))
      : [];
  return { phase: "certificate", routes: [...requested, ...carried] };
}

export function failedDomainSetup(
  routes: DeploymentHostingDomain[],
  detail: string,
  preservePrimary = false,
): HostingDomainSetup {
  return { phase: "failed", routes, detail: sanitizeLogText(safeErrorMessage(detail)), preservePrimary };
}

class InactiveRelease extends Error {}

// ACM and CloudFront report progress at least every 30s. Leave room for slow
// provider reads, and let another process recover a lost worker after 2 minutes.
const leaseMs = 120_000;

async function claimVerification(projectId: string, id: string) {
  const row = await repos.deployment.activeHostingDomainSetup(projectId, id);
  const receipt = row?.publication as DeploymentConfigSnapshot["awsPublication"];
  const pending = receipt?.domainSetup;
  if (!row?.destination || !pending || (pending.lease && pending.lease.until > Date.now())) return;
  const { lease: _expired, ...setup } = pending;
  const owner = randomUUID();
  const store = (state: HostingDomainSetup | null, primary?: string) => {
    const next =
      state && state.phase !== "failed"
        ? { ...state, lease: { owner, until: Date.now() + leaseMs } }
        : state;
    return repos.deployment.updateHostingDomainSetup(
      id,
      projectId,
      row.organizationId,
      receipt.url,
      next,
      primary,
    );
  };
  if (!await store(setup)) return;
  return { org: row.organizationId, dest: row.destination, url: receipt.url, setup, owner, store };
}

export async function verifyHostingDomains(projectId: string, id: string) {
  // Claims and writes share the teardown lock. Never reserve a pool connection
  // for the minutes AWS spends issuing a certificate or propagating aliases.
  const claim = await withProjectRuntimeLock(projectId, () => claimVerification(projectId, id));
  if (!claim) return;
  const { org, dest, url, setup, owner, store } = claim;
  const withClaim = <T>(write: (state: HostingDomainSetup, receipt: NonNullable<DeploymentConfigSnapshot["awsPublication"]>) => Promise<T>) =>
    withProjectRuntimeLock(projectId, async () => {
      const row = await repos.deployment.activeHostingDomainSetup(projectId, id);
      const current = row?.publication as DeploymentConfigSnapshot["awsPublication"];
      if (current?.domainSetup?.lease?.owner !== owner || current.url !== url)
        throw new InactiveRelease();
      return write(current.domainSetup, current);
    });
  const withMutation = <T>(write: () => Promise<T>) => withClaim(() => write());
  // Only curated, bounded events leave the verifier. Provider logs may contain
  // signed URLs, resource IDs, raw queries or credentials.
  const events = [...(setup.events ?? [])];
  const note = (message: string) => {
    if (events.at(-1)?.message !== message) events.push({ at: Date.now(), message });
    if (events.length > 20) events.shift();
  };
  const save = (state: HostingDomainSetup) =>
    withClaim(current => store({ ...state, events, removeDefaultAfter: current.removeDefaultAfter }));
  let progress: HostingDomainSetup = setup;
  try {
    const { adapter } = await releaseDomains(org, projectId, { ...dest, provider: "aws" }, url);
    if (setup.access) {
      const { access } = setup;
      note(access.enabled ? "Restoring the default address" : "Removing the default route");
      await save(setup);
      await withClaim(async (_, receipt) => {
        const site = await adapter();
        const { revision, resource, primaryHostname } = receipt;
        if (site.domain !== setup.routes[0]?.hostname || (!access.enabled &&
            (!primaryHostname || primaryHostname !== access.primary || !site.aliases.includes(primaryHostname) ||
              !awsComposePrimaryDomain(dest.compose, [primaryHostname]))))
          throw new Error("The primary domain changed. Review your routes again.");
        if (!!("defaultAddressDisabled" in site && site.defaultAddressDisabled) === access.enabled) {
          const routes = awsComposeRoutes(dest.compose);
          if (dest.kind === "compose" && (!revision || !resource || !routes.length))
            throw new Error("The current deployment has no active public route.");
          await adapter({
            hostnames: [site.domain], revision: access.revision,
            defaultAddress: { enabled: access.enabled, primary: access.primary,
              ...(dest.kind === "compose" && { compose: { revision, resource, routes } }) },
          });
        }
        await store(null);
      });
      return;
    }
    note("Checking the domain and its HTTPS certificate");
    await save(progress);
    const { configured, failedHostnames, failures } = await configureReleaseDomains(
      org,
      projectId,
      adapter,
      setup.routes,
      AbortSignal.timeout(15 * 60_000),
      () => {},
      undefined,
      {
        withMutation,
        phase: async (next, detail) => {
          if (next === progress.phase && !detail) return;
          if (next === "edge") note("Waiting for CloudFront to activate HTTPS at its edge locations");
          else if (next === "dns") note("Checking the DNS records and connecting traffic");
          else if (detail?.includes("ISSUED") || detail?.includes("reusing")) note("HTTPS certificate ready");
          else if (detail?.includes("PENDING_VALIDATION")) note("Waiting for AWS to validate domain ownership");
          else note("Preparing the HTTPS certificate");
          progress = {
            routes: setup.routes,
            phase: next,
            preservePrimary: setup.preservePrimary,
            ...(next === "certificate" && { validationRecords: progress.validationRecords }),
          };
          await save(progress);
        },
        manualValidation: async (record) => {
          note("Add the validation record at your DNS provider to continue");
          const others =
            progress.validationRecords?.filter((r) => r.hostname !== record.hostname) ?? [];
          progress = { ...progress, validationRecords: [...others, record] };
          await save(progress);
        },
      },
    );
    const primary = awsComposePrimaryDomain(dest.compose, configured);
    const failed = failures.length
      ? failedDomainSetup(
          setup.routes.filter((route) => failedHostnames.includes(route.hostname)),
          failures.join(" · "),
          setup.preservePrimary || !!primary,
        )
      : null;
    await withClaim(async current => {
      const next = setup.preservePrimary ? undefined : primary;
      if (!failed && next && current.removeDefaultAfter === next) {
        const site = await adapter();
        // Hand off without the completed verifier's lease so the next phase starts immediately.
        note("DNS configured. The custom domain is now primary");
        const stored = await repos.deployment.updateHostingDomainSetup(id, projectId, org, url, {
          phase: "edge", routes: [{ hostname: site.domain }], events,
          access: { enabled: false, primary: next, revision: site.revision },
        }, next);
        if (stored) startHostingDomainVerification(projectId, id);
      } else await store(failed && { ...failed, events }, next);
    });
  } catch (error) {
    if (error instanceof InactiveRelease) return;
    await save({
      ...progress,
      phase: "failed",
      detail: sanitizeLogText(safeErrorMessage(error)),
    }).catch((err) => {
      if (!(err instanceof InactiveRelease)) throw err;
    });
  }
}

export function startHostingDomainVerification(projectId: string, id: string) {
  runOutsideAdvisoryLock(() =>
    runOutsideProjectRuntimeLock(() => {
      void verifyHostingDomains(projectId, id).catch((error) =>
        reportCaughtError(error, "projects/hosting-domain-verification"),
      );
    }),
  );
}

export async function recoverHostingDomainVerifications() {
  const pending = await repos.deployment.listPendingHostingDomainSetups();
  await mapConcurrent(pending, 3, (row) => verifyHostingDomains(row.projectId, row.id));
  return { checked: pending.length };
}
