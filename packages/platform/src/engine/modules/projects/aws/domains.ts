import { setTimeout as delay } from "node:timers/promises";
import { AppError, safeErrorMessage } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import type {
  HostingDomainSetupPhase,
  HostingValidationRecord,
  DeploymentHostingDomain,
} from "@repo/contracts";
import type { SiteDomainChange } from "@repo/adapters/compute";
import { hostingDns, publishCertificateProof } from "../../dns/hosting-domain-dns";
import {
  attachReleaseDomains,
  availableHostingHostname,
  type DomainAdapter,
} from "../hosting-domain-access";

/** One viewer certificate and one distribution change cover the whole release.
 * Traffic records are cut over independently after the aliases become active. */
export function releaseDomainValidation(
  org: string,
  routes: DeploymentHostingDomain[],
  log: (message: string) => void,
  manualValidation?: (record: HostingValidationRecord) => Promise<void>,
) {
  const byHost = new Map(routes.map((route) => [route.hostname, route]));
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
  org: string,
  id: string,
  adapter: DomainAdapter,
  routes: DeploymentHostingDomain[],
  jobSignal: AbortSignal,
  log: (message: string) => void,
  measureCertificate?: (durationMs: number) => void,
  background?: {
    withMutation: NonNullable<SiteDomainChange["withMutation"]>;
    phase: (phase: Exclude<HostingDomainSetupPhase, "failed">, detail?: string) => Promise<void>;
    manualValidation: (record: HostingValidationRecord) => Promise<void>;
  },
) {
  if (!routes.length) return { configured: [], failures: [], failedHostnames: [] };
  const byHostname = new Map(routes.map((route) => [route.hostname, route]));
  const hostnames = [...byHostname.keys()];
  const automatic = routes.some((route) => route.dnsCredentialId);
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
  let site = await attachReleaseDomains(
    id,
    adapter,
    {
      hostnames,
      ...(background && { withMutation: background.withMutation }),
      validation:
        automatic || background
          ? {
              signal,
              write: (...args) =>
                background ? background.withMutation(() => write(...args)) : write(...args),
              progress: async (message) => {
                log(message);
                if (background) await background.phase("certificate", message);
              },
              measureCertificate,
            }
          : undefined,
    },
    background &&
      (async (existing) => {
        const ready = await waitForEdge(existing);
        await background.phase("certificate");
        return ready;
      }),
  );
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
      throw new AppError(
        "CloudFront changed before DNS was configured. Retry verification.",
        409,
        "HOSTING_DOMAIN_CHANGED",
      );
    for (const route of routes) {
      signal.throwIfAborted();
      try {
        if (!live.aliases.includes(route.hostname))
          throw new Error("The hostname is no longer on this distribution.");
        if (route.dnsCredentialId) {
          if (background) await availableHostingHostname(id, route.hostname);
          await hostingDns(
            org,
            id,
            live,
            route.hostname,
            true,
            false,
            route.dnsCredentialId,
            route.replacement,
          );
          configured.push(route.hostname);
          log(
            `DNS configured for https://${route.hostname}. DNS resolvers may still have a cached answer.`,
          );
        } else {
          log(
            `Custom domain attached: ${route.hostname}. Check its DNS record in Domains & Routes.`,
          );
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
