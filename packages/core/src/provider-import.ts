import { AWS_REGIONS } from "./providers/aws/regions";

/** A provider link records an observation, never authority to operate a release.
 * Keep secrets, environment values, raw API replies and source out of these DTOs. */
export const providerImportKinds = {
  cloudflare: {
    worker: "Workers & Static Assets",
    pages: "Pages",
  },
  aws: {
    cloudfront: "CloudFront sites",
    lambda: "Lambda functions",
    "lambda-web": "Lambda Web Functions",
    ecs: "ECS applications",
    s3: "S3 websites",
    ec2: "EC2 instances",
    rds: "RDS databases",
    elasticache: "ElastiCache",
    efs: "EFS file systems",
  },
} as const;
export type ImportProvider = keyof typeof providerImportKinds;
export type ProviderImportKind = {
  [K in ImportProvider]: keyof (typeof providerImportKinds)[K];
}[ImportProvider];
const webRegions = AWS_REGIONS.filter((region) => region.webFunctions);

export function providerImportRegions(kind: ProviderImportKind) {
  if (kind === "cloudfront" || Object.hasOwn(providerImportKinds.cloudflare, kind)) return [];
  return kind === "lambda-web" ? webRegions : AWS_REGIONS;
}

export function providerImportLabel(kind: ProviderImportKind) {
  return { ...providerImportKinds.cloudflare, ...providerImportKinds.aws }[kind];
}

export interface ProviderResource {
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

export interface ProviderInspection extends ProviderResource {
  ecs?: EcsInspection;
  domains: string[];
  components: { name: string; detail: string }[];
  variables: string[];
  releases: { id: string; createdAt?: string; detail?: string }[];
  warnings: string[];
  consoleUrl: string;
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
