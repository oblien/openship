import { isDeepStrictEqual } from "node:util";
import { AppError, PRICING, planLimits, resolvePlan, type CloudCapacityPool, type PlanTierId } from "@repo/core";
import { getOblienClient } from "./oblien-client";
import { env } from "../config/env";
import { z } from "zod";
import { toOblienVmLimits, type NamespaceResourceLimits } from "@repo/adapters";

type NamespaceLimits = ReturnType<typeof cloudNamespaceLimits>;

/** Customer policy is explicit in the catalog. Oblien resolves current usage,
 * enforces aggregate allocation atomically and meters the credit balance. */
export function cloudNamespaceLimits(tier: PlanTierId) {
  return { ...resolvePlan(tier).oblienLimits };
}

const hosting = PRICING.oblien.freeStaticHosting;
const freePublishingLimits = {
  max_pages: planLimits("free").maxProjects,
  pages_max_storage_bytes: hosting.maxBytes,
  pages_max_upload_bytes: hosting.maxArchiveBytes,
  pages_monthly_deployments: hosting.monthlyDeployments,
  uploads_max_pending: hosting.maxPendingUploads,
  uploads_monthly_bytes: hosting.monthlyUploadBytes,
} satisfies NamespaceResourceLimits;

type NamespacePolicy = { resource_limits: NamespaceResourceLimits; metadata?: Record<string, unknown> };
const savedCap = z.object({ applied: z.int().nonnegative(), previous: z.int().nonnegative().nullable() });
const publishingKeys = Object.keys(freePublishingLimits) as (keyof typeof freePublishingLimits)[];

/** Save the original value alongside each cap we actually change. A matching
 * number alone never proves OpenShip owns a limit. Operator edits win. */
function publishingPolicy(tier: PlanTierId, current: NamespacePolicy): NamespacePolicy {
  const limits: NamespaceResourceLimits = {};
  const stored = current.metadata?.openshipFreePublishing;
  const saved = z.record(z.string(), z.unknown()).safeParse(stored).data ?? {};
  const next: Record<string, z.infer<typeof savedCap>> = {};
  for (const key of publishingKeys) {
    const value = current.resource_limits[key] ?? null;
    const entry = savedCap.safeParse(saved[key]).data;
    const owned = entry && entry.applied === value;
    const original = owned ? entry.previous : value;
    const cap = freePublishingLimits[key];
    if (tier === "free" && cap != null && (original === null || original > cap)) {
      next[key] = { applied: cap, previous: original };
      if (value !== cap) limits[key] = cap;
    } else if (owned) {
      limits[key] = original;
    }
  }
  if (isDeepStrictEqual(next, saved)) return { resource_limits: limits };
  return { resource_limits: limits, metadata: { ...current.metadata, openshipFreePublishing: next } };
}

function cloudPolicy(tier: PlanTierId, desired: NamespaceLimits, current: NamespacePolicy): NamespacePolicy {
  const publishing = tier !== "free" || env.OPENSHIP_STATIC_UPLOADS_ENABLED
    ? publishingPolicy(tier, current) : undefined;
  return { ...publishing, resource_limits: { ...toOblienVmLimits(desired), ...publishing?.resource_limits } };
}

export function initialCloudNamespacePolicy(): NamespacePolicy {
  return cloudPolicy("free", cloudNamespaceLimits("free"), { resource_limits: {} });
}

/** Publishing is independent of VM allocation, credit top-ups and checkout. */
export function syncCloudPublishingLimits(namespace: string, tier: PlanTierId) {
  return applyNamespaceLimits(namespace, (current, status) => {
    if (status !== "active")
      throw new AppError("Static publishing is unavailable for this Cloud space.", 403, "STATIC_PUBLISHING_INACTIVE");
    return publishingPolicy(tier, current);
  });
}

/** Submit the verified subscription's declared policy under the billing lock.
 * The provider also enforces the saved paid contract before any client sync.
 * This updates no credits, usage or balance. Retail plans declare finite VM
 * and total caps; stricter saved caps are sent unchanged, including on renewal. */
export async function syncCloudResourceLimits(
  namespace: string,
  tier: PlanTierId,
  desired: NamespaceLimits = cloudNamespaceLimits(tier),
): Promise<void> {
  return applyNamespaceLimits(namespace, current => cloudPolicy(tier, desired, current));
}

export async function syncNamespaceResourceLimits(namespace: string, desired: NamespaceLimits): Promise<void> {
  return applyNamespaceLimits(namespace, () => ({ resource_limits: toOblienVmLimits(desired) }));
}

async function applyNamespaceLimits(
  namespace: string,
  policy: (current: NamespacePolicy, status: string) => NamespacePolicy,
): Promise<void> {
  const client = getOblienClient();
  const { success, data: current } = await client.namespaces.get(namespace);
  if (success === false || !current)
    throw new AppError("Cloud resource limits could not be read", 502, "CLOUD_RESOURCE_LIMITS_UNCONFIRMED");
  if (current.slug !== namespace) throw new AppError("Cloud namespace ownership changed", 502, "CLOUD_NAMESPACE_MISMATCH");
  const patch = policy({ resource_limits: current.resource_limits ?? {}, metadata: current.metadata }, current.status);
  // Compare declared policy, never Oblien's effective_resource_limits. Confirm
  // ownership in the same write so an upgrade can safely restore each field.
  const keys = Object.keys(patch.resource_limits) as (keyof NamespaceResourceLimits)[];
  const matches = (data: typeof current) =>
    keys.every(key => (data.resource_limits?.[key] ?? null) === patch.resource_limits[key]) &&
    (!patch.metadata || isDeepStrictEqual(data.metadata?.openshipFreePublishing, patch.metadata.openshipFreePublishing));
  if (matches(current)) return;
  const { success: confirmed, data: updated } = await client.namespaces.update(current.id, patch);
  if (confirmed === false || updated?.slug !== namespace || !matches(updated)) {
    throw new AppError("Cloud resource limits were not confirmed", 502, "CLOUD_RESOURCE_LIMITS_UNCONFIRMED");
  }
}

const capacityResponse = z.object({ success: z.literal(true), data: z.object({
  slug: z.string(),
  effective_resource_limits: z.object({ max_vms: z.number().nonnegative().nullable(),
    max_vcpus: z.number().nonnegative().nullable().optional(),
    max_ram_mb: z.number().nonnegative().nullable().optional(),
    max_disk_gb: z.number().nonnegative().nullable().optional(),
    max_total_vcpus: z.number().nonnegative().nullable(), max_total_ram_mb: z.number().nonnegative().nullable(),
    max_total_disk_gb: z.number().nonnegative().nullable() }).optional(),
  allocated_resource_usage: z.object({ vms: z.number().nonnegative(), vcpus: z.number().nonnegative(),
    ram_mb: z.number().nonnegative(), disk_gb: z.number().nonnegative(), pending_updates: z.number().int().nonnegative() }).optional(),
}) });

/** Read actual reserved capacity from Oblien. Openship never reconstructs this
 * from service counts, cached VM rows or the customer's credit balance. */
async function readNamespaceCapacity(namespace: string) {
  const parsed = capacityResponse.safeParse(await getOblienClient().namespaces.get(namespace));
  if (!parsed.success) throw new AppError("Cloud capacity could not be verified. Please retry.", 503, "CLOUD_CAPACITY_UNAVAILABLE");
  const { data } = parsed.data;
  if (data.slug !== namespace) throw new AppError("Cloud namespace ownership changed", 502, "CLOUD_NAMESPACE_MISMATCH");
  return data;
}

function presentCapacity(data: Awaited<ReturnType<typeof readNamespaceCapacity>>) {
  const limits = data.effective_resource_limits, used = data.allocated_resource_usage;
  if (!limits || !used) return {};
  return {
    workspaces: { used: used.vms, max: limits.max_vms },
    vcpus: { used: used.vcpus, max: limits.max_total_vcpus },
    ramMb: { used: used.ram_mb, max: limits.max_total_ram_mb },
    diskGb: { used: used.disk_gb, max: limits.max_total_disk_gb },
  };
}

export async function readCloudCapacity(namespace: string) {
  return presentCapacity(await readNamespaceCapacity(namespace));
}

/** Admission requires a complete, authoritative snapshot. Missing measurements
 * must not be interpreted as an empty pool or reconstructed from service rows. */
export async function readCloudCapacityPool(namespace: string): Promise<CloudCapacityPool> {
  return capacityPool(await readCloudCapacity(namespace));
}

function capacityPool(capacity: ReturnType<typeof presentCapacity>): CloudCapacityPool {
  if (!capacity.vcpus || !capacity.ramMb || !capacity.diskGb || !capacity.workspaces) {
    throw new AppError("Cloud capacity could not be verified. Retry when the provider is available.",
      503, "CLOUD_CAPACITY_UNAVAILABLE");
  }
  return {
    cpuCores: capacity.vcpus,
    memoryMb: capacity.ramMb,
    diskMb: { used: capacity.diskGb.used * 1024, max: capacity.diskGb.max === null ? null : capacity.diskGb.max * 1024 },
    workspaces: capacity.workspaces,
  };
}

/** Build sizing uses Oblien's current effective limits, including stricter
 * account/platform caps. The pricing catalog is not an allocation measurement. */
export async function readCloudBuildCapacity(namespace: string) {
  const data = await readNamespaceCapacity(namespace);
  const limits = data.effective_resource_limits;
  if (!limits || limits.max_vcpus === undefined || limits.max_ram_mb === undefined ||
      limits.max_disk_gb === undefined) {
    throw new AppError("Cloud build capacity could not be verified. Please retry.",
      503, "CLOUD_CAPACITY_UNAVAILABLE");
  }
  return {
    pool: capacityPool(presentCapacity(data)),
    workspace: {
      cpuCores: limits.max_vcpus,
      memoryMb: limits.max_ram_mb,
      diskMb: limits.max_disk_gb === null ? null : limits.max_disk_gb * 1024,
    },
  };
}
