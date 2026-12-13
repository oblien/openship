import { repos } from "@repo/db";
import { assertWorkerLink, workerInventoryOwner } from "../../compute/cloudflare/ownership";
import { createProvisionLock } from "../../../lib/provision-lock";
import type { CloudflareInventoryRequest, WorkerStorageRequest } from "@repo/contracts";
import { AppError, ConflictError, type WorkerEventApproval } from "@repo/core";
import { assertWorkerEventApproval } from "../../compute/cloudflare/approval";
import {
  cloudflareManagedReleases,
  cloudflareImports,
  readExistingWorker,
  cloudflareInventory,
  cloudflareWorkerStorage,
  buildCloudflare,
  cancelCloudflareBuild,
} from "@repo/adapters/compute";
import { cloudflareBilling } from "../../billing/cloudflare/billing";
import { cloudflareBackupStorage } from "../../backup-destinations/cloudflare/r2";
import { cloudflareWorkerAccount } from "../../compute/cloudflare/workers";
import type { AccountOptions } from "../cloud-account";

export function cloudflareAccount({
  org,
  fields,
  secrets,
  billingAccess,
  linkedWorker,
}: AccountOptions) {
  const storage = cloudflareWorkerStorage(fields.accountId, secrets.apiToken);
  const workers = cloudflareWorkerAccount(fields.accountId, secrets.apiToken, org, linkedWorker);
  const checkLink = (name: string) =>
    assertWorkerLink(org, fields.accountId, secrets.apiToken, name);
  return {
    checkLink,
    verify: workers.verify,
    compute: workers,
    imports: () => cloudflareImports(fields.accountId, secrets.apiToken),
    async workerReview(name: string, owner?: { projectId: string; credentialId: string }) {
      if (
        owner &&
        !(await repos.project.canReviewWorkerLink(org, owner.projectId, owner.credentialId, name))
      )
        throw new ConflictError(
          "Only the owning project can renew a Worker link before its first upload.",
        );
      await assertWorkerLink(org, fields.accountId, secrets.apiToken, name, owner?.projectId);
      return (await readExistingWorker(fields.accountId, secrets.apiToken, name)).review;
    },
    async cloudflareInventory(input: CloudflareInventoryRequest) {
      const inventory = await cloudflareInventory(fields.accountId, secrets.apiToken, input);
      if (input.kind !== "Worker") return inventory;
      const lookup = await workerInventoryOwner(org, fields.accountId);
      for (const item of inventory.items) {
        const owner = lookup(item);
        if (!owner) continue;
        item.managed = true;
        item.ownership = owner.ownership;
      }
      return inventory;
    },
    workerStorage(input: WorkerStorageRequest) {
      if (input.action === "list") return storage.manage(input);
      const key = ["worker-storage", fields.accountId, input.kind, input.name].join(":");
      return createProvisionLock(key).run(() => storage.manage(input));
    },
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
    checkReleaseRemoval(project: string, events?: WorkerEventApproval) {
      if (events) assertWorkerEventApproval(events);
      return workers.managed.checkRemoval(project, events);
    },
    removeRelease(project: string, events?: WorkerEventApproval) {
      if (events === undefined) return workers.managed.remove(project);
      assertWorkerEventApproval(events);
      return workers.managed.remove(project, events);
    },
    cancelRelease: cancelCloudflareBuild,
    releases: () => cloudflareManagedReleases(workers.managed, buildCloudflare),
    dns: undefined,
    billing:
      billingAccess === "account"
        ? () => cloudflareBilling(workers.account, secrets.apiToken)
        : undefined,
  };
}
