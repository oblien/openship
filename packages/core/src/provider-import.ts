import { awsImportKinds, awsImportRegions, awsProjectKinds } from "./providers/aws/imports";
import { cloudflareImportKinds, cloudflareProjectKinds } from "./providers/cloudflare/account";
import type { CloudAccountProvider, ProviderRegion } from "./providers/accounts";

/** A provider link records an observation, never authority to operate a release.
 * Keep secrets, environment values, raw API replies and source out of these DTOs. */
export const providerImportKinds = {
  cloudflare: cloudflareImportKinds,
  aws: awsImportKinds,
} as const satisfies Partial<Record<CloudAccountProvider, Record<string, string>>>;
export type ImportProvider = keyof typeof providerImportKinds;
export type ProviderImportKind = {
  [K in ImportProvider]: keyof (typeof providerImportKinds)[K];
}[ImportProvider];

// The provider owns the mapping. Discovery can inventory more kinds than
// OpenShip can represent as an application. Never infer eligibility from a
// display label, discovery rank or the presence of a hostname.
const projectKinds = { ...awsProjectKinds, ...cloudflareProjectKinds } as const;
export type ProviderProjectKind = keyof typeof projectKinds;
export function isProviderProjectKind(kind: string): kind is ProviderProjectKind {
  return Object.hasOwn(projectKinds, kind);
}
export function providerProjectKind(kind: ProviderImportKind) {
  return isProviderProjectKind(kind) ? projectKinds[kind] : undefined;
}

export const importProviders = Object.keys(providerImportKinds) as ImportProvider[];

export function isImportProvider(value: unknown): value is ImportProvider {
  return typeof value === "string" && Object.hasOwn(providerImportKinds, value);
}

// The same catalog drives the account picker, schema, discovery capability and
// validation. Region availability is defined by each provider.
export const providerImportOptions: {
  [P in ImportProvider]: {
    defaultKind: keyof (typeof providerImportKinds)[P] & ProviderProjectKind;
    discovery: boolean;
    regions: (kind: keyof (typeof providerImportKinds)[P]) => readonly ProviderRegion[];
  };
} = {
  cloudflare: { defaultKind: "worker", discovery: false, regions: () => [] },
  aws: { defaultKind: "cloudfront", discovery: true, regions: awsImportRegions },
};

function importEntries<P extends ImportProvider>(provider: P) {
  const kinds = providerImportKinds[provider];
  const { regions } = providerImportOptions[provider];
  return Object.keys(kinds).map((key) => {
    const kind = key as keyof typeof kinds;
    return [
      key as ProviderImportKind,
      { provider, label: kinds[kind] as string, regions: regions(kind) },
    ] as const;
  });
}
const importResources = new Map(importProviders.flatMap(importEntries));

export function providerForImportKind(kind: ProviderImportKind) {
  return importResources.get(kind)!.provider;
}

export function providerImportRegions(kind: ProviderImportKind) {
  return importResources.get(kind)!.regions;
}

export function providerImportLabel(kind: ProviderImportKind) {
  return importResources.get(kind)!.label;
}

export interface ProviderResource {
  /** An OpenShip-owned Worker cannot be controlled through provider import. */
  managed?: boolean;
  id: string;
  name: string;
  status: string;
  detail?: string;
  revision?: string;
}
export type ImportDataKind = "rds" | "elasticache" | "efs";
export interface EcsResourceSelection {
  kind: ImportDataKind;
  id: string;
  services: string[];
}
export interface EcsSelection {
  services: string[];
  resources: EcsResourceSelection[];
}
export interface ImportedContainer {
  name: string;
  image?: string;
  ports: string[];
  variables: string[];
  customStartup: boolean;
  storage: boolean;
}
export interface ImportedEcsService {
  name: string;
  id: string;
  createdAt?: string;
  revision?: string;
  launch: string;
  desired: number;
  running: number;
  cpu?: number;
  memory?: number;
  containers: ImportedContainer[];
  dependsOn: string[];
  routes: { target: string; port: number; container: string; rules: string[] }[];
  /** Only included in the account-wide selection screen. */
  projectId?: string;
}
export interface EcsInspection {
  services: ImportedEcsService[];
  resources: (EcsResourceSelection & ProviderResource)[];
}

export function ecsSelection(ecs: EcsInspection): EcsSelection {
  return {
    services: ecs.services.map((service) => service.name),
    resources: ecs.resources.map(({ kind, id, services }) => ({ kind, id, services })),
  };
}

export interface ResourceRef {
  kind: ProviderImportKind;
  region?: string;
  id: string;
}
export interface ProviderInspection extends ProviderResource {
  /** Read-only references. Never grant control or teardown authority. */
  related?: (ResourceRef & ProviderResource)[];
  ecs?: EcsInspection;
  domains: string[];
  components: { name: string; detail: string }[];
  variables: string[];
  releases: { id: string; createdAt?: string; detail?: string }[];
  warnings: string[];
  consoleUrl: string;
}

function isImportedService({ kind }: Pick<ResourceRef, "kind">) {
  return isProviderProjectKind(kind) || ["rds", "elasticache", "dynamodb"].includes(kind);
}

/** Feed the standard project read model without fabricating a local runtime,
 * a release we own, credentials, or executable Docker service records. */
export function providerProject(
  link: Pick<ProviderImport, "kind" | "domains" | "ecs" | "related">,
) {
  const category = providerProjectKind(link.kind);
  if (!category) return undefined; // Legacy inventory-only link. Permit safe unlinking.
  const workloadType =
    category === "assets" || category === "site"
      ? "static"
      : category === "function" && !link.domains.length
        ? "worker"
        : "web";
  const serviceCount =
    (link.ecs?.services.length ?? 1) +
    (link.ecs?.resources.filter(isImportedService).length ?? 0) +
    (link.related?.filter(isImportedService).length ?? 0);
  return {
    category,
    serviceCount,
    projectType: category === "services" ? ("services" as const) : ("app" as const),
    workloadType,
    hasServer: workloadType === "web",
    hasBuild: false,
    framework: workloadType === "static" ? "static" : "unknown",
    providerUrl: link.domains[0] ? "https://" + link.domains[0] : undefined,
  };
}

export const providerChangeKinds = ["scale", "redeploy", "release", "invalidate"] as const;
export type ProviderChangeKind = (typeof providerChangeKinds)[number];
export interface ProviderControl {
  kind: ProviderChangeKind;
  target: string;
  current: string;
  choices?: { id: string; detail?: string }[];
}
export function validReplicaChange(value: string | undefined, current: string) {
  return !!value && /^(?:[1-9][0-9]?|100)$/.test(value) && value !== current;
}
export function supportsProviderControls(kind: ProviderImportKind) {
  return ["worker", "pages", "ecs", "lambda", "lambda-web", "cloudfront"].includes(kind);
}

export interface ProviderImport extends ProviderInspection {
  /** Last submission only. The observed deployment is refreshed independently. */
  change?: {
    kind: ProviderChangeKind;
    target: string;
    value?: string;
    startedAt: string;
    status: "sending" | "accepted" | "unknown";
  };
  provider: ImportProvider;
  kind: ProviderImportKind;
  region?: string;
  credentialId: string;
  identity: string;
  clusterIdentity?: string;
  syncedAt: string;
}
