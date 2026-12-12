import type { LogEntry, ResourceConfig } from "@repo/adapters";
import { AppError, managedReleaseTarget, type DeployTarget } from "@repo/core";
import { repos, type Deployment, type Project } from "@repo/db";
import { completeDeploymentExecution, releaseDeploymentExecution } from "./deployment-cancellation";
import { executeRuntimeRelease } from "./runtime-release/execute";
import { buildOnRuntime } from "./runtime-release/build";
import { publishRuntimeRelease } from "./runtime-release/deploy";

/** Work already admitted and owned by the deployment job. */
export interface ReleaseExecution {
  project: Project;
  dep: Deployment;
  buildSessionId: string;
  cancellationSignal: AbortSignal;
  /** Observe prior provider work only. Recovery never admits a fresh build. */
  recovering?: boolean;
  initialLogs: LogEntry[];
  reservedBuildResources?: ResourceConfig | null;
  onBuildFinished(): Promise<void>;
}

interface ReleaseExecutor {
  execute(execution: ReleaseExecution): Promise<void>;
  /** External jobs can survive the worker. Runtime builds stop through their bound runtime adapter. */
  cleanupCancelled?(dep: Deployment, project: Project): Promise<void>;
}

const runtimeStages = { build: buildOnRuntime, publish: publishRuntimeRelease };
const runOnRuntime: ReleaseExecutor = { execute: execution => executeRuntimeRelease(execution, runtimeStages) };

const managedExecutor = {
  execute: async execution => (await import("./managed-release")).executeManagedRelease(execution),
  cleanupCancelled: async (dep, project) => (await import("./managed-release")).cancelManagedRelease(dep, project),
} satisfies ReleaseExecutor;

const executors = {
  aws: managedExecutor,
  cloudflare: managedExecutor,
  local: runOnRuntime,
  server: runOnRuntime,
  cloud: runOnRuntime,
  cluster: runOnRuntime,
} satisfies Record<DeployTarget, ReleaseExecutor>;

/** Old snapshots defer placement to the runtime's existing binding resolver. */
export function releaseExecutorFor<T extends DeployTarget>(target: T): (typeof executors)[T];
export function releaseExecutorFor(target?: DeployTarget | null): ReleaseExecutor;
export function releaseExecutorFor(target?: DeployTarget | null): ReleaseExecutor {
  if (target == null) return runOnRuntime;
  if (!Object.hasOwn(executors, target)) {
    throw new AppError("Unsupported deployment target.", 400, "UNSUPPORTED_DEPLOYMENT_TARGET");
  }
  return executors[target];
}

/** The worker still holds the execution fence. A failed cleanup leaves the durable
 * session open so Stop or the scheduled recovery can retry the provider hook. */
export async function finishReleaseExecution(dep: Deployment, project: Project, sessionId: string, signal: AbortSignal) {
  const target = (dep.meta as { deployTarget?: DeployTarget } | null)?.deployTarget ?? managedReleaseTarget(project);
  const cleanup = target && Object.hasOwn(executors, target) ? releaseExecutorFor(target).cleanupCancelled : undefined;
  if (cleanup) {
    try {
      const current = await repos.deployment.findById(dep.id);
      // Publication can outlive the controller or its database connection.
      // Drop the in-memory owner, but retain the lease for the next sweep.
      if (!current || ["queued", "building", "deploying"].includes(current.status)) {
        releaseDeploymentExecution(dep.id, signal);
        return;
      }
      if (current.status === "cancelled") await cleanup(current, project);
    } catch (error) {
      releaseDeploymentExecution(dep.id, signal);
      throw error;
    }
  }
  await completeDeploymentExecution(dep.id, sessionId, signal);
}
