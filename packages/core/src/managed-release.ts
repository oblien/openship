import { STACKS, type StackId } from "./stacks";
import type { DeployTarget } from "./types";
import { isHostedTarget, type HostingKind } from "./providers/accounts";
import type { AwsReleaseDestination } from "./providers/aws/release";

import type { CloudflareReleaseDestination } from "./providers/cloudflare/release";
export type { CloudflareReleaseDestination } from "./providers/cloudflare/release";

interface HostingBinding {
  awsRelease?: unknown;
  cloudflareRelease?: unknown;
  deployTarget?: unknown;
}

export function managedReleaseTarget(project: HostingBinding) {
  if (project.cloudflareRelease) return "cloudflare";
  if (project.awsRelease) return "aws";
  if (isHostedTarget(project.deployTarget)) return project.deployTarget;
}

interface ReleaseBinding {
  awsRelease?: AwsReleaseDestination | null;
  cloudflareRelease?: CloudflareReleaseDestination | null;
}

export function managedDestination(project: ReleaseBinding) {
  if (project.cloudflareRelease)
    return { ...project.cloudflareRelease, provider: "cloudflare" as const, region: undefined };
  if (project.awsRelease) return { ...project.awsRelease, provider: "aws" as const };
}

export type ManagedDestination = NonNullable<ReturnType<typeof managedDestination>>;

/** Build preferences may change between releases without moving the application. */
export function sameManagedDestination(left: ManagedDestination, right: ManagedDestination) {
  return (
    left.provider === right.provider &&
    left.credentialId === right.credentialId &&
    left.kind === right.kind &&
    left.region === right.region
  );
}

/** A live operation may use a release only on its original account, region and runtime. */
export function matchingManagedDestination(
  project: ReleaseBinding,
  snapshot: (ReleaseBinding & { deployTarget?: unknown }) | null | undefined,
) {
  if (
    !snapshot ||
    (snapshot.cloudflareRelease && snapshot.awsRelease) ||
    (project.cloudflareRelease && project.awsRelease)
  )
    return;
  const deployed = managedDestination(snapshot);
  const saved = managedDestination(project);
  if (
    deployed &&
    saved &&
    snapshot.deployTarget === deployed.provider &&
    sameManagedDestination(deployed, saved)
  )
    return deployed;
}

export function safeReleasePath(path: string): boolean {
  return (
    path.length <= 300 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").includes("..") &&
    !/[\x00-\x1f]/.test(path)
  );
}

export function managedHostingKind(
  framework: string,
  workload: string | undefined,
): HostingKind | undefined {
  if (workload === "static") return "static";
  if (workload !== "web" || !Object.hasOwn(STACKS, framework)) return;
  const { language } = STACKS[framework as StackId];
  if (language === "javascript" || language === "typescript") return "node";
}

export function validNodeReleaseEntry(entry?: string): boolean {
  return entry === undefined || (safeReleasePath(entry) && /\.[cm]?js$/.test(entry));
}

export function isProviderManagedRelease(project: HostingBinding) {
  return !!managedReleaseTarget(project);
}

export function projectLifecycleCapabilities(
  project: HostingBinding & { activeDeploymentId?: string | null },
) {
  if (isProviderManagedRelease(project))
    return { toggle: !!project.activeDeploymentId, managedDelivery: true };
  const supported =
    !project.deployTarget ||
    ["local", "server", "cloud", "cluster"].includes(String(project.deployTarget));
  return { toggle: supported, managedDelivery: false };
}

/** Cancellation is fenced during the provider's atomic traffic switch. */
export function isManagedReleasePublishing(
  target: DeployTarget | null | undefined,
  status: string,
) {
  return isHostedTarget(target) && status === "deploying";
}
export const isAwsReleasePublishing = isManagedReleasePublishing;
