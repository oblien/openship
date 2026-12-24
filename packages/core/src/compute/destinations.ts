import { cloudAccountProviderForCredential } from "../providers/accounts";
import { AWS_COMPUTE } from "../providers/aws/account";
import { AZURE_COMPUTE } from "../providers/azure/account";
import { GCP_COMPUTE } from "../providers/gcp/account";
import { CLOUDFLARE_COMPUTE } from "../providers/cloudflare/account";

export const COMPUTE_PROVIDERS = {
  aws: AWS_COMPUTE,
  azure: AZURE_COMPUTE,
  gcp: GCP_COMPUTE,
  cloudflare: CLOUDFLARE_COMPUTE,
} as const;

export type ComputeProvider = keyof typeof COMPUTE_PROVIDERS;
export function cloudAccountRegion(
  provider: ComputeProvider,
  fields?: Readonly<Record<string, string>>,
): string {
  const config = COMPUTE_PROVIDERS[provider];
  return ("regionField" in config && fields?.[config.regionField]) || config.region;
}
export type VmComputeProvider = {
  [K in ComputeProvider]: (typeof COMPUTE_PROVIDERS)[K]["kind"] extends "vm" ? K : never;
}[ComputeProvider];
export const COMPUTE_PROVIDER_IDS: readonly ComputeProvider[] = Object.keys(
  COMPUTE_PROVIDERS,
) as ComputeProvider[];
export function providesVirtualMachines(id: ComputeProvider): id is VmComputeProvider {
  return COMPUTE_PROVIDERS[id].kind === "vm";
}
export const VM_COMPUTE_PROVIDERS = COMPUTE_PROVIDER_IDS.filter(providesVirtualMachines);
/** Server setup supports both provider-hosted VM consent and account-managed
 * machines. Only the latter can use the compute API to change infrastructure. */
export const VM_PROVIDER_IDS = ["oblien", ...VM_COMPUTE_PROVIDERS] as const;
export type VmProvider = (typeof VM_PROVIDER_IDS)[number];

export function isVmProvider(id: string | undefined): id is VmProvider {
  return VM_PROVIDER_IDS.some((provider) => provider === id);
}

export function usesVmAuthorization(id: string): id is Exclude<VmProvider, ComputeProvider> {
  return isVmProvider(id) && !VM_COMPUTE_PROVIDERS.some((provider) => provider === id);
}

export const ACTIVE_COMPUTE_STATES = [
  "creating",
  "resizing",
  "starting",
  "stopping",
  "publishing",
  "routing",
  "deleting",
] as const;
export const COMPUTE_DESTINATION_STATES = [
  ...ACTIVE_COMPUTE_STATES,
  "ready",
  "deleted",
  "failed",
] as const;
export type ComputeDestinationState = (typeof COMPUTE_DESTINATION_STATES)[number];
export function isComputeOperationActive(state: ComputeDestinationState): boolean {
  return ACTIVE_COMPUTE_STATES.some((active) => active === state);
}
export const VM_DISK_GIB = { minimum: 30, maximum: 4096 } as const;
export const DEFAULT_VM_DISK_GIB = 50;
export const VM_CREATION_STEPS = [
  "queued",
  "provisioning",
  "allocating",
  "booting",
  "connecting",
] as const;
export const VM_PROVISION_STEPS = [
  ...VM_CREATION_STEPS,
  "rolling_back",
  "cleanup_required",
] as const;
export type VmProvisionStep = (typeof VM_PROVISION_STEPS)[number];
export const VM_POWER_ACTIONS = ["start", "stop"] as const;
export type VmPowerAction = (typeof VM_POWER_ACTIONS)[number];

/** Azure's stopped-but-allocated VM can either resume or release its compute allocation. */
export function vmPowerActions(provider: VmProvider, state?: string): VmPowerAction[] {
  if (state === "running") return ["stop"];
  const config = usesVmAuthorization(provider) ? undefined : COMPUTE_PROVIDERS[provider];
  const canDeallocate = config && "supportsDeallocation" in config && config.supportsDeallocation;
  if (state === "stopped") return canDeallocate ? ["start", "stop"] : ["start"];
  if (state === "deallocated" && canDeallocate) return ["start"];
  return [];
}

export type ComputeAction = VmPowerAction | "create" | "resize" | "publish" | "route" | "delete";

export function computeProviderForCredential(
  providerId: string,
  fields?: Readonly<Record<string, string>>,
): ComputeProvider | undefined {
  const provider = cloudAccountProviderForCredential(providerId);
  const id = COMPUTE_PROVIDER_IDS.find((id) => id === provider);
  if (!id) return;
  const config = COMPUTE_PROVIDERS[id];
  if (fields && "enabled" in config && !config.enabled(fields)) return;
  return id;
}

export interface ComputePortRule {
  protocol: "tcp" | "udp";
  port: number;
  source: string;
}
export interface ComputeSpec {
  /** First-boot configuration pinned at creation. Older VM specs use the original Docker payload. */
  bootstrap?: "ssh-only";
  /** Provider-selected placement recorded when the VM request is accepted. */
  availabilityZone?: string;
  ports?: ComputePortRule[];
  region: string;
  size: string;
  diskGiB: number;
  /** Public IPv4 of this controller. Only this address may open the management SSH port. */
  managementIp?: string;
}
