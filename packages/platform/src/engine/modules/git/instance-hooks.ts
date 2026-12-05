import { AppError, type GitProviderDefinition, type GitRepositoryRef } from "@repo/core";
import { repos } from "@repo/db";
import { createProvisionLock } from "../../lib/provision-lock";
import { newRepositoryHookKey, repositoryHookKey, webhookScope } from "./webhook-keys";
import type { GitRepositoryWebhooks } from "./types";
import { instanceProject, withInstanceConnection, type InstanceRequest } from "./instance-client";

interface OwnedHook {
  id: number;
  url: string;
}
interface HookProtocol {
  listOwned(request: InstanceRequest, scope: string): Promise<OwnedHook[]>;
  register(
    request: InstanceRequest,
    scope: string,
    existing: OwnedHook | undefined,
    url: string,
    key: string,
  ): Promise<{ id: number }>;
  setActive(request: InstanceRequest, hook: OwnedHook, active: boolean): Promise<unknown>;
  delete(request: InstanceRequest, hook: OwnedHook): Promise<unknown>;
}
export function instanceHooks(
  provider: GitProviderDefinition,
  org: string,
  ref: GitRepositoryRef,
  authorize: () => Promise<void>,
  protocol: HookProtocol,
): GitRepositoryWebhooks {
  const { origin } = instanceProject(provider, ref);
  const scope = webhookScope(org, ref);
  async function withHooks<T>(
    run: (request: InstanceRequest, hooks: OwnedHook[]) => Promise<T>,
  ): Promise<T> {
    await authorize();
    return withInstanceConnection(provider, org, origin, async (request) =>
      run(request, await protocol.listOwned(request, scope)),
    );
  }
  async function updateOwned(
    id: string,
    run: (request: InstanceRequest, hook: OwnedHook) => Promise<unknown>,
  ) {
    if (!/^[1-9]\d*$/.test(id)) throw new AppError("Invalid webhook ID", 400);
    await withHooks(async (request, hooks) => {
      const hook = hooks.find((hook) => String(hook.id) === id);
      if (hook) await run(request, hook);
    });
  }
  return {
    async register(options) {
      const url =
        options.url ?? (await import("../../lib/public-url")).sharedWebhookUrl(ref.provider);
      if (!options.projectId) throw new AppError("A linked OpenShip project is required.", 400);
      const projectId = options.projectId;
      return createProvisionLock(provider.id + "-hook:" + scope).run(async () => {
        const [target, siblings] = await Promise.all([
          repos.project.findById(projectId),
          repos.project.findByGitRepo(ref, [org]),
        ]);
        if (target?.organizationId !== org) throw new AppError("Project not found", 404);
        // One remote hook serves all environments. Persist its encrypted key on
        // every linked project so deleting or transferring a sibling preserves delivery.
        const projects = new Map([...siblings, target].map((project) => [project.id, project]));
        const rows = await Promise.all(
          [...projects.values()].map(async (row) => ({
            row,
            key: await repositoryHookKey(row, ref),
          })),
        );
        const current = rows.find((entry) => entry.key !== null);
        const { key, sealed } =
          current?.key && current.row.webhookSecret
            ? { key: current.key, sealed: current.row.webhookSecret }
            : await newRepositoryHookKey(scope);
        const hook = await withHooks((request, owned) =>
          protocol.register(request, scope, owned[0], url, key),
        );
        await Promise.all(
          rows
            .filter((entry) => entry.key !== key)
            .map(({ row }) => repos.project.update(row.id, { webhookSecret: sealed })),
        );
        return { id: String(hook.id), events: ["push"] };
      });
    },
    async setActive(id, active) {
      await updateOwned(id, (request, hook) => protocol.setActive(request, hook, active));
    },
    async delete(id) {
      await updateOwned(id, protocol.delete);
    },
  };
}
