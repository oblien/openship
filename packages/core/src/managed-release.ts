import {
  EMPTY_WORKER_SCHEDULE,
  eventIdentity,
  type WorkerEventApproval,
} from "./providers/cloudflare/worker-events";
import { LINKABLE_WORKER_NAME } from "./providers/cloudflare/worker-config";
import { gitProviderDefinition } from "./git-providers";
import { hasProjectRepository, type ProjectGitSource } from "./project-source";
import { STACKS, type StackId } from "./stacks";
import type { DeployTarget } from "./types";
import { isHostedTarget, type HostingKind } from "./providers/accounts";
import type { AwsReleaseDestination } from "./providers/aws/release";

import type { CloudflareReleaseDestination } from "./providers/cloudflare/release";
export { workerUploadAcknowledged } from "./providers/cloudflare/release";
export type {
  CloudflareReleaseDestination,
  WorkerChange,
  WorkerPublicationProgress,
} from "./providers/cloudflare/release";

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
  if (left.provider === "cloudflare" && right.provider === "cloudflare") {
    const identity = (value: CloudflareReleaseDestination) =>
      JSON.stringify([
        value.reviewRequired,
        value.linkedWorker?.name,
        value.linkedWorker?.version,
        value.linkedWorker?.fingerprint,
        value.linkedWorker?.secrets,
        value.wranglerEnv,
        (value.storage ?? [])
          .map((row) => [
            row.kind,
            row.binding,
            row.target,
            row.createdAt,
            row.sourceId,
            row.sourceName,
          ])
          .sort(),
      ]);
    if (
      identity(left) !== identity(right) ||
      eventIdentity(left.events) !== eventIdentity(right.events)
    )
      return false;
  }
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
  if (framework === "cloudflare-worker") return workload === "web" ? "node" : undefined;
  if (workload === "static") return "static";
  if (workload !== "web" || !Object.hasOwn(STACKS, framework)) return;
  const { language } = STACKS[framework as StackId];
  if (language === "javascript" || language === "typescript") return "node";
}

/** Shared by draft review, project writes and the frozen single-app build. */
export interface ManagedAppBuildInput extends ProjectGitSource {
  source?: string | null;
  localPath?: string | null;
  build?: string | null;
  roles?: readonly unknown[] | null;
  releaseCommands?: readonly string[] | null;
}

export function managedAppBuildIssue(input: ManagedAppBuildInput) {
  if (
    input.source !== "git" ||
    input.localPath ||
    !hasProjectRepository(input) ||
    !gitProviderDefinition(input.gitProvider)?.capabilities.buildCheckout
  )
    return "requiresGit";
  if (input.build === "dockerfile") return "noDockerfile";
  if (input.roles?.length) return "noRoles";
  if (input.releaseCommands?.length) return "noReleaseCommands";
}

export const workerBuildMessages = {
  requiresGit: "Import a Git repository that OpenShip can check out to deploy this Worker.",
  noDockerfile: "Choose a native Worker build instead of a Dockerfile.",
  noRoles: "Remove background roles to deploy this Worker.",
  noReleaseCommands: "Remove release commands to deploy this Worker.",
} satisfies Record<NonNullable<ReturnType<typeof managedAppBuildIssue>>, string>;

export function hasWorkerObjects(release: CloudflareReleaseDestination) {
  const config = release.events?.config;
  return !!(config?.durable_objects || config?.exports || config?.migrations);
}

/** A saved Wrangler configuration is part of the destination. A branch
 * scan or partial settings update cannot turn it into a Node server. */
export function cloudflareFrameworkIssue(
  release: CloudflareReleaseDestination | null | undefined,
  framework: string | null | undefined,
  workload?: string,
) {
  if (framework === "cloudflare-worker") {
    if (release?.kind !== "node") return "Select Cloudflare Workers for a native Worker project.";
    if (release.entrypoint) return "Set the Worker entry point in your Wrangler configuration.";
    if (workload !== undefined && workload !== "web")
      return "Choose a web workload for this Cloudflare Worker.";
    if (release.linkedWorker && hasWorkerObjects(release))
      return "Use a new Worker for Durable Objects. Linked Workers cannot add Durable Object classes.";
    if (
      release.linkedWorker &&
      (!LINKABLE_WORKER_NAME.test(release.linkedWorker.name) ||
        !release.linkedWorker.version ||
        !/^[a-f0-9]{64}$/.test(release.linkedWorker.fingerprint))
    )
      return "Review and approve the existing Worker before deployment.";
  } else if (
    release?.reviewRequired ||
    release?.linkedWorker ||
    release?.wranglerEnv ||
    release?.storage ||
    release?.events
  ) {
    return "Select the Cloudflare Worker framework to use Wrangler settings.";
  }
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
  if (isProviderManagedRelease(project)) {
    const release = project.cloudflareRelease;
    const events = release && typeof release === "object" && "events" in release && release.events;
    const httpOnly =
      !events ||
      eventIdentity(events as WorkerEventApproval) === eventIdentity(EMPTY_WORKER_SCHEDULE);
    return { toggle: !!project.activeDeploymentId && httpOnly, managedDelivery: true };
  }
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
