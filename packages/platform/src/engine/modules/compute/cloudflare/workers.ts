import { assertWorkerLink } from "./ownership";
import { repos } from "@repo/db";
import { AppError, type CloudflareReleaseDestination } from "@repo/core";
import { cloudflareWorkers } from "@repo/adapters/compute";
import { createProvisionLock } from "../../../lib/provision-lock";
import { cloudflareDnsProvider } from "../../dns/providers/cloudflare.provider";

const conflict = (message: string) => new AppError(message, 409, "HOSTING_DOMAIN_CHANGED");

export function cloudflareWorkerAccount(
  account: string,
  token: string,
  organizationId?: string,
  linkedWorker?: CloudflareReleaseDestination["linkedWorker"],
) {
  const credentials = { accountId: account, apiToken: token };
  return cloudflareWorkers(
    account,
    token,
    {
      assertWritable: organizationId
        ? async (project, name) => {
            if (linkedWorker)
              return assertWorkerLink(organizationId, account, token, name, project);
            await repos.project.assertWorkerAvailable(organizationId, account, name, {
              id: project,
              kind: "git",
            });
          }
        : undefined,
      lock: (hostname) => createProvisionLock("compute:worker-domain:" + account + ":" + hostname),
      async zoneId(hostname) {
        const zone = await cloudflareDnsProvider.findZone(credentials, hostname);
        if (!zone || zone.status !== "active" || zone.accountId !== account)
          throw conflict("Select a domain in the same Cloudflare account as the Worker.");
        return zone.id;
      },
      async checkRecords(zoneId, hostname) {
        const records = await cloudflareDnsProvider.listRecords(credentials, zoneId, {
          name: hostname,
        });
        if (records.some((r) => ["A", "AAAA", "CNAME", "NS", "HTTPS", "SVCB"].includes(r.type)))
          throw conflict(`${hostname} has existing DNS records. Choose an unused subdomain.`);
      },
    },
    organizationId
      ? (project, resource, revision) =>
          repos.deployment.unfinishedWorkerConsumers(organizationId, project, resource, revision)
      : undefined,
    linkedWorker,
  );
}
