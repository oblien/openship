import { isHostedTarget } from "@repo/core";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config";
import { resolveEffectiveTarget, resolveSnapshotRuntimeMode } from "../../lib/deployment-runtime";
import { instanceAuthorization } from "../../lib/instance-authorization";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { platform } from "../../lib/platform-config";
import { resolveBuildRuntimeModes } from "./build-execution-plan";
import type { DeploymentConfigSnapshot } from "./build.service";
import { snapshotToClass } from "./deployment-class";

/** The local installation owns its hosts. Managed hosts belong to the organization. */
export async function assertDirectRuntimeAccess(ctx: ExecutionContext): Promise<void> {
  if (env.CLOUD_MODE) await requireOrganizationAdmin(ctx);
  else await instanceAuthorization.assert(ctx);
}

/** Classify execution as the pipeline does. Static files can have a bare
 * serving identity even when every build command runs in Docker. */
export async function assertBuildRuntimeAccess(
  ctx: ExecutionContext,
  snapshot: DeploymentConfigSnapshot,
  willRunServices: boolean,
): Promise<void> {
  if (isHostedTarget(snapshot.deployTarget) || snapshot.runtimeMode === "docker" || willRunServices)
    return;
  const base = platform();
  const effectiveTarget = resolveEffectiveTarget(base.target, snapshot);
  const { buildRuntimeMode } = resolveBuildRuntimeModes({
    workload: snapshotToClass(snapshot).workload,
    baseTarget: base.target,
    effectiveTarget,
    serverId: snapshot.serverId,
    willRunServices,
    hasPrebuiltImage: Boolean(snapshot.releaseImageRef || snapshot.handoverAppImage),
    runtimeMode: snapshot.runtimeMode,
    cloudStaticHosting: snapshot.cloudStaticHosting,
  });
  if ((buildRuntimeMode ?? resolveSnapshotRuntimeMode(snapshot, effectiveTarget, base)) === "bare")
    await assertDirectRuntimeAccess(ctx);
}
