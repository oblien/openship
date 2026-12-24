import { DEFAULT_GIT_PROVIDER, normalizeProjectRootDirectory } from "@repo/core";
import type { DeploymentConfig } from "./types";

type DraftSource = Pick<
  DeploymentConfig,
  "gitProvider" | "owner" | "repo" | "localPath" | "uploadSessionId"
> & {
  options: Pick<DeploymentConfig["options"], "rootDirectory">;
};

// Branch changes can preserve operator edits. Deployment retries add the
// branch separately because an ensured project is bound to a specific ref.
export function draftSourceKey(source: DraftSource) {
  return JSON.stringify([
    source.gitProvider ?? DEFAULT_GIT_PROVIDER,
    source.owner,
    source.repo,
    normalizeProjectRootDirectory(source.options.rootDirectory),
    source.localPath,
    source.uploadSessionId,
  ]);
}
