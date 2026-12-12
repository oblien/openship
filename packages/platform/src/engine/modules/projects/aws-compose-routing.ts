import {
  AppError,
  awsComposePrimaryDomain,
  awsComposeRoutes,
  awsComposeRoutingIssue,
  changedAwsRoutes,
  safeErrorMessage,
  withAwsComposeRoutes,
  type AwsComposeOptions,
} from "@repo/core";
import { sanitizeLogText } from "../deployments/build-log-sanitize";
import { diagnostics } from "@repo/core/diagnostics";
import { repos } from "@repo/db";
import type { UpdateAwsComposeRoutesInput } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { findActiveDeployment } from "../../lib/active-deployment";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { assertResourceInOrg } from "../../lib/resource-access";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import type { DeploymentConfigSnapshot } from "../deployments/build.service";
import { releaseHostingDns } from "../dns/hosting-domain-dns";
import { activeDelivery } from "./project-delivery";

function updatedPlan(plan: AwsComposeOptions, routes: UpdateAwsComposeRoutesInput["routes"]) {
  let next;
  try {
    next = withAwsComposeRoutes(plan, routes);
  } catch {
    throw new AppError(
      "Choose each running app only once. New services need to be deployed first.",
      400,
    );
  }
  const issue = awsComposeRoutingIssue(next);
  if (issue) throw new AppError(issue, 400);
  return next;
}

/** Return once admitted. Hold the same project lock as publishing, deletion and
 * domain verification through AWS completion, without keeping HTTP open. */
export function updateAwsComposeRoutes(
  ctx: ExecutionContext,
  id: string,
  input: UpdateAwsComposeRoutesInput,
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
      const receipt = meta?.awsPublication;
      const expected = project.awsRelease;
      const deployed = meta?.awsRelease;
      if (
        !active ||
        active.id !== input.deploymentId ||
        active.status !== "ready" ||
        !receipt?.revision ||
        expected?.kind !== "compose" ||
        !expected.compose ||
        deployed?.kind !== "compose" ||
        !deployed.compose
      )
        throw new AppError(
          "Refresh the active managed container deployment before updating routes.",
          409,
        );
      if (receipt.domainSetup && receipt.domainSetup.phase !== "failed")
        throw new AppError("Wait for domain verification to finish before changing routing.", 409);
      const liveRoutes = awsComposeRoutes(deployed.compose);
      const savedRoutes = awsComposeRoutes(expected.compose);
      if (
        liveRoutes.length !== input.live.length ||
        savedRoutes.length !== input.saved.length ||
        changedAwsRoutes(input.live, liveRoutes).size ||
        changedAwsRoutes(input.saved, savedRoutes).size
      )
        throw new AppError("Routing has changed. Refresh the project before editing again.", 409);
      const live = updatedPlan(deployed.compose, input.routes);
      const saved = updatedPlan(expected.compose, input.routes);
      const routes = awsComposeRoutes(live);
      const prior = managedReleaseUrls(active);
      const primary = prior && prior.primaryUrl !== prior.providerUrl ? new URL(prior.primaryUrl).hostname : undefined;
      const sharedPrimary = primary && awsComposePrimaryDomain(live, [primary]);
      if (!!routes.length !== !!liveRoutes.length && !input.confirmPublicAccessChange)
        throw new AppError("Confirm the change to public access and AWS charges.", 400);
      // A retry can find the distribution already gone. The adapter still
      // requires the exact revision before withdrawing any surviving site.
      if (
        liveRoutes.length &&
        !routes.length &&
        !input.distributionRevision &&
        project.lifecycleOperation?.kind !== "routing"
      )
        throw new AppError("Review connected domains before making the project private.", 400);
      if (
        !changedAwsRoutes(routes, liveRoutes).size &&
        !changedAwsRoutes(routes, savedRoutes).size &&
        project.lifecycleOperation?.kind !== "routing"
      ) {
        resolve({ queued: false });
        return;
      }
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
      await progress("Checking the active AWS stack");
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
        await repos.deployment.recordAwsComposeRouting({
          id: active.id,
          organizationId: org,
          projectId: id,
          revision: receipt.revision,
          expected,
          live,
          saved,
          providerUrl: result.url,
          primaryHostname: result.url && sharedPrimary ? sharedPrimary : null,
        });
      } catch (error) {
        diagnostics.warn("project-routing", "The routing operation failed.");
        await repos.project.update(id, {
          lifecycleOperation: {
            kind: "routing",
            status: "failed",
            error: applied
              ? "AWS applied the changes, but OpenShip could not save the result. Retry the same routing change."
              : sanitizeLogText(safeErrorMessage(error)).slice(0, 500),
          },
        });
      }
    }).catch((error) => {
      reject(error);
      if (!(error instanceof AppError))
        diagnostics.warn("aws-compose-routing", "Could not finish route update.", error);
    });
  });
}
