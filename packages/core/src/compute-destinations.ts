import { CLOUD_ACCOUNTS, cloudAccountProviderForCredential, cloudflareWorkersEnabled } from "./cloud-accounts";
export const COMPUTE_PROVIDERS = {
  aws: {
    ...CLOUD_ACCOUNTS.aws,
    kind: "vm",
    inventoryScope: "region",
    resourceConsoleUrl: (id: string, region: string) =>
      id.startsWith("arn:aws:cloudformation:")
        ? `https://console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(region)}#/stacks/events?stackId=${encodeURIComponent(id)}`
        : undefined,
    region: "us-east-1",
    size: "t3.small",
  },
  azure: {
    ...CLOUD_ACCOUNTS.azure,
    kind: "vm",
    inventoryScope: "resource-group",
    resourceConsoleUrl: (id: string) =>
      id.startsWith("/subscriptions/")
        ? "https://portal.azure.com/#resource" + id.split("/").map(encodeURIComponent).join("/")
        : undefined,
    region: "eastus",
    size: "Standard_B2s",
  },
  gcp: {
    ...CLOUD_ACCOUNTS.gcp,
    pricingCalculator: { url: "https://cloud.google.com/products/calculator", label: "Google Cloud Pricing Calculator" },
    kind: "vm",
    inventoryScope: "region",
    resourceConsoleUrl: (bound: string) => {
      const match = /^projects\/([a-z0-9-]+)\/zones\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)#\d+$/.exec(bound);
      return match ? `https://console.cloud.google.com/compute/instancesDetail/zones/${match[2]}/instances/${match[3]}?project=${match[1]}` : undefined;
    },
    region: "us-central1",
    size: "e2-medium",
  },
  cloudflare: {
    ...CLOUD_ACCOUNTS.cloudflare,
    label: "Cloudflare Workers",
    kind: "worker",
    region: "global",
    size: "worker",
  },
} as const;

export const WORKER_BUNDLE_LIMITS = { bytes: 3_000_000, files: 512 } as const;
/** Commercial AWS regions share this IAM role ARN format. */
export const AWS_IAM_ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/;

export function isGoogleProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value);
}

export function isGoogleServiceAccountKey(value: unknown): value is {
  type: "service_account";
  client_email: string;
  private_key: string;
  project_id?: unknown;
} {
  if (!value || typeof value !== "object") return false;
  const key = value as Record<string, unknown>;
  return (
    key.type === "service_account" &&
    typeof key.private_key === "string" &&
    typeof key.client_email === "string" &&
    /^[^@\s]+@[^@\s]+\.gserviceaccount\.com$/.test(key.client_email)
  );
}

export function isAzureAccountId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function isAzureResourceGroupName(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-zA-Z0-9_().-]{1,90}$/.test(value) && !value.endsWith(".")
  );
}

export type ComputeProvider = keyof typeof COMPUTE_PROVIDERS;
export function cloudAccountRegion(
  provider: ComputeProvider,
  fields?: Readonly<Record<string, string>>,
): string {
  return (provider === "aws" && fields?.defaultRegion) || COMPUTE_PROVIDERS[provider].region;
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
export type VmPowerAction = "start" | "stop";

/** Azure's stopped-but-allocated VM can either resume or release its compute allocation. */
export function vmPowerActions(
  provider: VmProvider,
  state?: string,
): VmPowerAction[] {
  if (state === "running") return ["stop"];
  if (state === "stopped") return provider === "azure" ? ["start", "stop"] : ["start"];
  if (state === "deallocated" && provider === "azure") return ["start"];
  return [];
}

export type ComputeAction = VmPowerAction | "create" | "resize" | "publish" | "route" | "delete";

export function computeProviderForCredential(providerId: string, fields?: Readonly<Record<string, string>>): ComputeProvider | undefined {
  const provider = cloudAccountProviderForCredential(providerId);
  if (provider === "cloudflare" && fields && !cloudflareWorkersEnabled(fields)) return undefined;
  return COMPUTE_PROVIDER_IDS.find((id) => id === provider);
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
