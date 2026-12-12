import { AppError } from "@repo/core";
import {
  cloudflareManagedReleases,
  cloudflareImports,
  buildCloudflare,
  cancelCloudflareBuild,
} from "@repo/adapters/compute";
import { cloudflareBilling } from "../../billing/cloudflare/billing";
import { cloudflareBackupStorage } from "../../backup-destinations/cloudflare/r2";
import { cloudflareWorkerAccount } from "../../compute/cloudflare/workers";
import type { AccountOptions } from "../cloud-account";

export function cloudflareAccount({ fields, secrets, billingAccess }: AccountOptions) {
  const workers = cloudflareWorkerAccount(fields.accountId, secrets.apiToken);
  return {
    verify: workers.verify,
    compute: workers,
    imports: () => cloudflareImports(fields.accountId, secrets.apiToken),
    backups: () => cloudflareBackupStorage(fields.accountId, secrets.apiToken),
    delivery: workers.managed.delivery,
    hostingDomains: workers.managed.domains,
    detachDomain: workers.managed.detach,
    hostingTraffic: workers.managed.traffic,
    async zoneTrafficAccess(project: string, domain: string, hostname: string) {
      const site = await workers.managed.domains(project, domain);
      const zoneId = site.zones[hostname];
      if (!zoneId || !site.aliases.includes(hostname))
        throw new AppError(
          "The Worker no longer owns this hostname.",
          409,
          "HOSTING_DOMAIN_CHANGED",
        );
      return { token: secrets.apiToken, zoneId };
    },
    removeRelease: (project: string) => workers.managed.remove(project),
    cancelRelease: cancelCloudflareBuild,
    releases: () => cloudflareManagedReleases(workers.managed, buildCloudflare),
    dns: undefined,
    billing:
      billingAccess === "account"
        ? () => cloudflareBilling(workers.account, secrets.apiToken)
        : undefined,
  };
}
