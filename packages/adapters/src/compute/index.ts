export * from "./machine";
export type {
  ManagedReleaseRequest,
  ManagedPublication,
  ManagedBuildInstructions,
  SiteDomainChange,
} from "./managed-release";
export {
  cloudflareWorkers,
  validateWorkerBundle,
  validateWorkerDomain,
  type WorkerAlias,
  type WorkerDomain,
} from "./cloudflare/workers";
export {
  cloudflareZoneGeo,
  cloudflareZoneTraffic,
  workerInvocations,
} from "./cloudflare/workers/analytics";
export {
  buildCloudflare,
  previewCloudflare,
  WorkerOutputError,
  cancelCloudflareBuild,
  type CloudflareBuildRequest,
  type CloudflareBuildOutput,
} from "./cloudflare/build";
export { awsBilling } from "./aws/billing";
export { azureBilling } from "./azure/billing";
export { awsMachineProvider } from "./aws/machine";
export { awsAccountAccess } from "./aws/account";
export { awsBackupStorage } from "./aws/backup";
export { googleMachineProvider } from "./gcp/machine";
export { azureMachineProvider } from "./azure/machine";
export { awsDnsClient } from "./aws/dns";
export { azureDnsClient } from "./azure/dns";
export * from "./dns-record-sets";
export {
  assertLink as assertWorkerReplacement,
  readExistingWorker,
} from "./cloudflare/workers/link";
export { cloudflareInventory } from "./cloudflare/workers/inventory";
export { workerStorage as cloudflareWorkerStorage } from "./cloudflare/workers/storage";
export { cloudflareManagedReleases } from "./cloudflare/workers/release";
export { awsManagedReleases, type AwsReleaseRequest } from "./aws/release";
export { cloudFrontTraffic } from "./aws/release/traffic";
export { removeAwsRelease } from "./aws/release/remove";
export { cancelReleaseBuild } from "./aws/release/build";
export { awsComposeObservability } from "./aws/compose/observability";
export { awsComposeDelivery } from "./aws/compose/delivery";
export { cancelComposeBuild } from "./aws/compose/build";
export { awsReleaseDelivery } from "./aws/release/delivery";
export { cloudFrontDomains } from "./aws/release/domains";

import type { CloudAccountProvider, HostingKind } from "@repo/core";
import type { ReleasePricing } from "@repo/contracts";
import { awsReleasePricing } from "./aws/release/pricing";

export const releasePricingAdapters: Partial<
  Record<CloudAccountProvider, (region: string, kind: HostingKind) => Promise<ReleasePricing>>
> = { aws: awsReleasePricing };
export { cloudflareImports } from "./cloudflare/import";
export { awsImports } from "./aws/import";
export type { ProviderImportDriver } from "./provider-import";
