import { awsComposeIssue, type AwsComposeOptions } from "./aws-compose";
import { AWS_REGIONS } from "./aws-regions";
import { managedHostingKind, validNodeReleaseEntry } from "./managed-release";
import type { CLOUD_ACCOUNTS } from "./cloud-accounts";

/** On-demand CodeBuild sizes shared by the Linux and ARM build images. */
export const AWS_BUILD_MACHINES = [
  {
    size: "small",
    name: "Small",
    computeType: "BUILD_GENERAL1_SMALL",
    vcpus: 2,
    memoryGiB: 4,
    diskGB: 64,
  },
  {
    size: "medium",
    name: "Medium",
    computeType: "BUILD_GENERAL1_MEDIUM",
    vcpus: 4,
    memoryGiB: 8,
    diskGB: 128,
  },
  {
    size: "large",
    name: "Large",
    computeType: "BUILD_GENERAL1_LARGE",
    vcpus: 8,
    memoryGiB: 16,
    diskGB: 128,
  },
  {
    size: "xlarge",
    name: "XLarge",
    computeType: "BUILD_GENERAL1_XLARGE",
    vcpus: 36,
    memoryGiB: 72,
    diskGB: 256,
    arm: { vcpus: 32, memoryGiB: 64 },
  },
  {
    size: "2xlarge",
    name: "2XLarge",
    computeType: "BUILD_GENERAL1_2XLARGE",
    vcpus: 72,
    memoryGiB: 144,
    diskGB: 824,
    arm: { vcpus: 48, memoryGiB: 96 },
  },
] as const;

export type AwsBuildSize = (typeof AWS_BUILD_MACHINES)[number]["size"];

export function isAwsBuildSize(value: unknown): value is AwsBuildSize {
  return AWS_BUILD_MACHINES.some((machine) => machine.size === value);
}

export function awsBuildMachine(
  size: AwsBuildSize = "small",
  kind: AwsReleaseDestination["kind"] = "static",
) {
  const machine = AWS_BUILD_MACHINES.find((machine) => machine.size === size);
  if (!machine) throw new Error("Choose a supported AWS build machine.");
  return kind === "node" && "arm" in machine ? { ...machine, ...machine.arm } : machine;
}

// CodeBuild's on-demand environment table lists regional restrictions separately
// for ARM_CONTAINER and BUILD_GENERAL1_2XLARGE. Public prices do not guarantee capacity.
// https://docs.aws.amazon.com/codebuild/latest/userguide/build-env-ref-compute-types.html
const doubleXLRegions = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "ap-south-1",
  "ap-south-2",
  "ap-east-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-northeast-1",
  "ap-northeast-2",
  "ca-central-1",
  "cn-north-1",
  "cn-northwest-1",
  "eu-central-1",
  "eu-central-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-south-2",
  "eu-north-1",
  "il-central-1",
  "me-south-1",
  "me-central-1",
  "sa-east-1",
]);
const armRegions = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "ap-east-1",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-5",
  "ap-southeast-7",
  "ap-southeast-6",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ca-central-1",
  "cn-north-1",
  "cn-northwest-1",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-south-1",
  "eu-south-2",
  "eu-north-1",
  "il-central-1",
  "me-south-1",
  "me-central-1",
  "sa-east-1",
]);
/** Both the build environment and the serving runtime must exist in the region. */
export function awsReleaseRegions(kind: AwsReleaseDestination["kind"]) {
  return AWS_REGIONS.filter(region => region.codebuild &&
    (kind === "static" || kind === "compose" || (kind === "node" && region.webFunctions && armRegions.has(region.id))));
}

export function availableAwsBuildMachines(kind: AwsReleaseDestination["kind"], region: string) {
  if (!awsReleaseRegions(kind).some(location => location.id === region)) return [];
  return AWS_BUILD_MACHINES.filter((m) => m.size !== "2xlarge" || doubleXLRegions.has(region)).map(
    (m) => awsBuildMachine(m.size, kind),
  );
}

export function supportsAwsBuildMachine(destination: AwsReleaseDestination): boolean {
  return availableAwsBuildMachines(destination.kind, destination.region).some(
    (machine) => machine.size === (destination.buildSize === undefined ? "small" : destination.buildSize),
  );
}

/** A project-owned provider destination. Credentials stay on the cloud account. */
export interface AwsReleaseDestination {
  credentialId: string;
  region: string;
  kind: keyof typeof CLOUD_ACCOUNTS.aws.hosting;
  compose?: AwsComposeOptions;
  /** Optional compiled HTTP server entry relative to the project root. */
  entrypoint?: string;
  buildSize?: AwsBuildSize;
  buildCache?: boolean;
  pageCache?: boolean;
}

export function awsPageCacheEnabled(destination: AwsReleaseDestination): boolean {
  return destination.kind === "node" && destination.pageCache !== false;
}

export function isAwsReleaseRegion(region: unknown): region is string {
  return AWS_REGIONS.some(location => location.codebuild && location.id === region);
}

export function awsDestinationReady(destination?: AwsReleaseDestination): boolean {
  return (
    !!destination?.credentialId &&
    supportsAwsBuildMachine(destination) &&
    (destination.kind === "compose" ? !!destination.compose?.confirmed && !awsComposeIssue(destination.compose) :
    !destination.compose && (destination.kind === "static" ||
      (destination.kind === "node" && validNodeReleaseEntry(destination.entrypoint))))
  );
}

export const awsHostingKind = managedHostingKind;
