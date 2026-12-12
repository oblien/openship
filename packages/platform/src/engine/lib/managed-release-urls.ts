import { isHostedTarget, isValidCustomHostname, isWildcardHostname } from "@repo/core";
import type { DeploymentConfigSnapshot } from "../modules/deployments/build.service";

/** The provider endpoint identifies the distribution even when visitors use a custom hostname. */
export function managedReleaseUrls(
  dep?: { meta?: unknown; url?: string | null; status?: string | null } | null,
) {
  const meta = dep?.meta as DeploymentConfigSnapshot | null;
  if (!dep || !meta || !isHostedTarget(meta.deployTarget)) return;
  const receipt = meta.deployTarget === "aws" ? meta.awsPublication : meta.cloudflarePublication;
  const providerUrl = receipt?.url || dep.url;
  if (!providerUrl) return;
  let hostname = receipt?.primaryHostname;
  // Older successful publications completed every automatic route before recording success.
  if (
    meta.deployTarget === "aws" &&
    receipt &&
    !("primaryHostname" in receipt) &&
    dep.status === "ready" &&
    !meta.deployWarning
  ) {
    hostname =
      meta.hostingDomains?.find((route) => route.dnsCredentialId)?.hostname ??
      (meta.hostingDnsCredentialId ? meta.hostingHostname : undefined);
  }
  const primaryUrl =
    hostname && isValidCustomHostname(hostname) && !isWildcardHostname(hostname)
      ? "https://" + hostname
      : providerUrl;
  return { providerUrl, primaryUrl };
}
