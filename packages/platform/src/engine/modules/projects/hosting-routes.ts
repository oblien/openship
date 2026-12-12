import { AppError, matchingManagedDestination, safeErrorMessage } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { repos } from "@repo/db";
import type { UpdateHostingRoutesInput } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { findActiveDeployment } from "../../lib/active-deployment";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { assertResourceInOrg } from "../../lib/resource-access";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import type { DeploymentConfigSnapshot } from "../deployments/build.service";
import { sanitizeLogText } from "../deployments/build-log-sanitize";
import { releaseHostingDns } from "../dns/hosting-domain-dns";
import { activeDelivery } from "./project-delivery";
import { hostingProvider } from "./hosting-provider";

/** Return once admitted. Hold the same project lock as publishing, deletion and
 * domain verification through provider completion, without keeping HTTP open. */
export function updateHostingRoutes(
  ctx: ExecutionContext,
  id: string,
  input: UpdateHostingRoutesInput,
) {
  const org = ctx.organizationId;
  return new Promise<{ queued: boolean }>((resolve, reject) => {
    void withProjectRuntimeLock(id, async () => {
      const project = await repos.project.findById(id);
      assertResourceInOrg(project, "Project", org, id);
      if (
        project.deletionInProgress ||
        project.disabledAt ||
        (project.lifecycleOperation && project.lifecycleOperation.kind !== "routing") ||
        (await repos.deployment.listInFlightByProject(id)).length
      )
        throw new AppError(
          "Finish the current project operation and enable the project before changing routes.",
          409,
        );
      const active = await findActiveDeployment(project);
      const meta = active?.meta as DeploymentConfigSnapshot | null;
      const deployed = matchingManagedDestination(project, meta);
      if (
        !active ||
        active.id !== input.deploymentId ||
        active.status !== "ready" ||
        !meta ||
        !deployed
      )
        throw new AppError(
          "Refresh the active deployment before updating routes.",
          409,
          "HOSTING_RELEASE_MISMATCH",
        );

      const prepare = hostingProvider(deployed).compose?.prepare;
      if (!prepare)
        throw new AppError(
          "This destination cannot update service routes in place.",
          409,
          "HOSTING_DELIVERY_UNAVAILABLE",
        );

      const plan = prepare(project, active, meta, input);
      if (!plan) return resolve({ queued: false });
      const { routes, sharedPrimary } = plan;
      const delivery = await activeDelivery(project, active);
      if (!delivery.updateRoutes)
        throw new AppError("This project does not support managed routing.", 409);
      const progress = async (message: string) => {
        await repos.project.update(id, {
          lifecycleOperation: {
            kind: "routing",
            status: "running",
            progress: message,
            checkedAt: new Date().toISOString(),
          },
        });
      };
      await progress("Checking the active deployment");
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "project:write",
        resourceType: "project",
        resourceId: id,
        after: { operation: "hosting.routes", deploymentId: active.id, routes },
      });
      resolve({ queued: true });
      let applied = false;
      try {
        const result = await delivery.updateRoutes({
          routes,
          progress,
          distributionRevision: input.distributionRevision,
          sharedPrimary,
          releaseDns: (target, aliases) => releaseHostingDns(org, id, target, aliases),
        });
        applied = true;
        await plan.record(result.url);
      } catch (error) {
        diagnostics.warn("project-routing", "The routing operation failed.");
        await repos.project.update(id, {
          lifecycleOperation: {
            kind: "routing",
            status: "failed",
            error: applied
              ? "The provider applied the changes, but OpenShip could not save the result. Retry the same routing change."
              : sanitizeLogText(safeErrorMessage(error)).slice(0, 500),
          },
        });
      }
    }).catch((error) => {
      reject(error);
      if (!(error instanceof AppError))
        diagnostics.warn("project-routing", "Could not finish route update.", error);
    });
  });
}
