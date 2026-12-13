import { randomUUID } from "node:crypto";
import {
  AppError,
  BUILD_ENV_VARS,
  gitProviderDefinition,
  isGitRepositoryPath,
  safeReleasePath,
} from "@repo/core";
import { previewCloudflare, WorkerOutputError } from "@repo/adapters/compute";
import type { WorkerPlan, WorkerPreviewRequest } from "@repo/contracts";
import type { ExecutionContext } from "../../../../context";
import { tryWithProvisionLock } from "../../../lib/provision-lock";
import { getGitProvider } from "../../git/provider";
import { requireManagedReleaseAccount } from "../../deployments/managed-release";
import { reviewCliRequirements } from "./plan";

// Reading a dynamic configuration runs repository code. Only explicit admin
// previews may start a builder. A passive scan never executes the config.
export async function previewWorker(
  ctx: ExecutionContext,
  id: string,
  input: WorkerPreviewRequest,
): Promise<WorkerPlan> {
  const { provider, owner, repo, branch, mode, root, install, build } = input;
  const definition = gitProviderDefinition(provider);
  if (
    !definition?.capabilities.buildCheckout ||
    !isGitRepositoryPath(definition, owner, repo) ||
    !safeReleasePath(root)
  )
    throw new AppError("Choose a supported Git repository and project root.", 400);
  await requireManagedReleaseAccount(ctx.organizationId, {
    provider: "cloudflare",
    credentialId: id,
    kind: "node",
    region: undefined,
  });
  const git = getGitProvider(provider);
  if (!git.buildCheckout) throw new AppError("This Git provider cannot prepare a Worker.", 400);
  const checkout = git.buildCheckout.bind(git);
  const result = await tryWithProvisionLock("cf-preview:" + ctx.organizationId, async () => {
    const ref = { provider, namespace: owner, name: repo };
    const repository = git.repository(ctx, ref);
    await repository.assertAccess("read");
    const commit = await repository.commit(branch);
    if (!commit || !/^[a-f0-9]{40}$/i.test(commit.sha))
      throw new AppError("Cannot resolve the selected Git revision.", 400);
    const projectId = "preview-" + randomUUID();
    const requirements = await previewCloudflare({
      projectId,
      deploymentId: randomUUID(),
      port: 3000,
      signal: AbortSignal.timeout(10 * 60_000),
      buildEnv: { ...BUILD_ENV_VARS, ...input.buildEnv },
      progress() {},
      checkout: (signal) => checkout({ ctx, projectId, owner, repo, commit: commit.sha, signal }),
      instructions: {
        stack: "cloudflare-worker",
        kind: "node",
        root,
        install,
        build,
        output: "",
        wranglerEnv: mode,
      },
    }).catch((error) => {
      if (error instanceof WorkerOutputError) throw new AppError(error.message, 400);
      // Never reflect raw builder output or a grant URL in an API error.
      throw new AppError(
        "Cloudflare preview failed. Check cf build for this mode, build dependencies and supported Worker settings.",
        400,
      );
    });
    return reviewCliRequirements(requirements, mode);
  });
  if (!result) throw new AppError("Another Cloudflare preview is running. Try again shortly.", 409);
  return result;
}
