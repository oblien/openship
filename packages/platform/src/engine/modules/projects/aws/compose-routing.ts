import {
  AppError,
  awsComposePrimaryDomain,
  awsComposeRoutes,
  awsComposeRoutingIssue,
  changedAwsRoutes,
  withAwsComposeRoutes,
  type AwsComposeOptions,
} from "@repo/core";
import { repos } from "@repo/db";
import type { UpdateHostingRoutesInput } from "@repo/contracts";
import { managedReleaseUrls } from "../../../lib/managed-release-urls";
import type { PrepareHostingRoutes } from "../hosting-provider";

function updatedPlan(plan: AwsComposeOptions, routes: UpdateHostingRoutesInput["routes"]) {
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

/** Translate the provider-independent route request into the live and saved
 * service plans. Only this provider owns the shape of its publication receipt. */
export const prepareAwsComposeRoutes: PrepareHostingRoutes = (project, active, meta, input) => {
  const receipt = meta?.awsPublication;
  const expected = project.awsRelease;
  const deployed = meta?.awsRelease;
  if (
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
  const primary =
    prior && prior.primaryUrl !== prior.providerUrl
      ? new URL(prior.primaryUrl).hostname
      : undefined;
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
    return;
  }
  return {
    routes,
    sharedPrimary,
    async record(providerUrl) {
      await repos.deployment.recordAwsComposeRouting({
        id: active.id,
        organizationId: project.organizationId,
        projectId: project.id,
        revision: receipt.revision,
        expected,
        live,
        saved,
        providerUrl,
        primaryHostname: providerUrl && sharedPrimary ? sharedPrimary : null,
      });
    },
  };
};
