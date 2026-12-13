import {
  type RegisteredGitProvider,
  type GitRepositoryRef,
  gitInstanceNamespace,
  isGitRepositoryPath,
  normalizeGitInstanceUrl,
} from "@repo/core";
import {
  repositorySigningKeys,
  webhookScope,
} from "@repo/platform/engine/modules/git/webhook-keys";
import {
  classifyChangedFiles,
  FORCE_DEPLOY_MESSAGE,
} from "@repo/platform/engine/modules/git/changed-files";
import { processGitDelivery } from "./webhook-delivery";
import { triggerBranchDeployments } from "./webhook-push";

/** A delivery cannot choose another instance's repository identity with a bare path. */
export function pushRepository(provider: RegisteredGitProvider, path: unknown, webUrl: unknown) {
  if (typeof path !== "string") return null;
  const slash = path.lastIndexOf("/");
  const namespace = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (slash < 1 || !isGitRepositoryPath(provider, namespace, name)) return null;
  let origin: string = provider.webBaseUrl;
  if (webUrl !== undefined || provider.id !== "gitlab") {
    if (typeof webUrl !== "string" || !URL.canParse(webUrl)) return null;
    const url = new URL(webUrl);
    if (!normalizeGitInstanceUrl(url.origin) || webUrl !== url.origin + "/" + path) return null;
    origin = url.origin;
  }
  return {
    provider: provider.id,
    namespace: gitInstanceNamespace(provider, origin, namespace),
    name,
  };
}

export async function verifyRepositoryPush(
  ref: GitRepositoryRef,
  matches: (secret: string) => boolean,
) {
  const keys = await repositorySigningKeys(ref);
  const organizationIds = [
    ...new Set(
      keys.filter(({ secret }) => secret && matches(secret)).map((row) => row.organizationId),
    ),
  ];
  return { valid: organizationIds.length > 0, organizationIds };
}

export function dispatchRepositoryPush(
  ref: GitRepositoryRef & { provider: RegisteredGitProvider["id"] },
  organizationIds: readonly string[],
  deliveryId: string,
  push: {
    ref?: string;
    before?: string;
    after?: string;
    defaultBranch?: string;
    commits?: Array<{ id: string; message: string }>;
  },
) {
  if (!push.ref?.startsWith("refs/heads/") || /^0+$/.test(push.after ?? ""))
    return { success: true, message: "Ignored non-branch push" };
  const after = push.after;
  if (!after || !/^[a-f\d]{40,64}$/i.test(after))
    return { success: false, error: "Invalid push revision" };
  const message = push.commits?.find((c) => c.id === after)?.message;
  return processGitDelivery(
    ref.provider,
    "push",
    (ref.namespace.startsWith("@") ? webhookScope(organizationIds[0], ref) : organizationIds[0]) +
      "/" +
      deliveryId,
    (handled) =>
      triggerBranchDeployments(
        {
          event: "push",
          repository: ref,
          branch: push.ref!.slice("refs/heads/".length),
          commitSha: after,
          commitMessage: message,
          defaultBranch: push.defaultBranch,
          organizationIds,
          actionEvent: {},
          async changes(repo, options) {
            // Provider payloads may omit commits and changed paths. Compare the full push.
            const comparison =
              push.before && !/^0+$/.test(push.before)
                ? await repo.compare(push.before, after)
                : null;
            const files = new Set(comparison?.files);
            if (!comparison || comparison.truncated || FORCE_DEPLOY_MESSAGE.test(message ?? ""))
              return { files, forceAll: true, truncated: comparison?.truncated };
            return { files, ...classifyChangedFiles(files, options) };
          },
        },
        handled,
      ),
  );
}
