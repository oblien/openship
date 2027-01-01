import type { ActionDeploymentRequest } from "@repo/db";
import type { DeploymentTriggerInput } from "./build.service";

/** Both plain and check-gated pushes must still target the current branch head. */
export function automaticDeploymentTarget(branch: string, revision: string, head: string) {
  const current = revision === head;
  return {
    revision,
    ref: `refs/heads/${branch}`,
    requirements: {},
    status: current ? "waiting" : "superseded",
    error: current ? null : "This push is older than the current repository branch.",
  } as const;
}

/** Pending pushes can replace each other, so re-evaluate the complete diff from
 * the deployed release instead of retaining the last push's partial service list. */
export function automaticDeploymentIntent(
  input: DeploymentTriggerInput,
): ActionDeploymentRequest["intent"] {
  return {
    serverId: input.serverId,
    environment: input.environment,
    commitMessage: input.commitMessage,
    forceAll: input.forceAll,
    forcePullImages: input.forcePullImages,
    acceptComposeChanges: input.acceptComposeChanges,
    smartRoute: true,
    ...(input.strictServiceScope ? { strictServiceScope: true, serviceIds: input.serviceIds } : {}),
    event: input.actionEvent,
  };
}
