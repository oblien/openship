/** Normalize an authenticated GitHub branch push for the shared deployment pipeline. */
import { webhookRepository } from "@repo/platform/engine/modules/github/webhook-repository";
import type { GitHubPushPayload } from "@repo/contracts";
import type { WebhookHandlerResult } from "@repo/platform/engine/modules/webhooks/webhook.types";
import { triggerBranchDeployments } from "../git/webhook-push";

export async function handlePush(
  payload: GitHubPushPayload,
  handledProjectIds: Set<string> = new Set(),
  organizationIds?: readonly string[],
): Promise<WebhookHandlerResult> {
  const repository = webhookRepository(payload);
  const ref = payload.ref;
  const commitSha = payload.head_commit?.id ?? payload.after;
  const defaultBranch = payload.repository?.default_branch;

  if (!repository) {
    return { success: false, event: "push", error: "Missing repository info in payload" };
  }

  if (payload.deleted) {
    return { success: true, event: "push", message: "Ignoring deleted branch push" };
  }

  if (!ref?.startsWith("refs/heads/")) {
    return {
      success: true,
      event: "push",
      message: `Ignoring non-branch ref: ${ref ?? "unknown"}`,
    };
  }

  const branch = ref.replace("refs/heads/", "");

  return triggerBranchDeployments(
    {
      event: "push",
      repository,
      branch,
      defaultBranch,
      commitSha,
      commitMessage: payload.head_commit?.message,
      organizationIds,
      matchesProject: (project) =>
        payload.installation?.id == null || project.installationId === payload.installation.id,
      actionEvent: { ...payload },
      forced: payload.forced,
    },
    handledProjectIds,
  );
}
