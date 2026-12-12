import {
  AppError,
  normalizeRepoPath,
  type GitProviderDefinition,
  type GitRepositoryRef,
} from "@repo/core";
import type { GitRepositorySummary, GitRepositoryInfo, GitHubFileContent } from "@repo/contracts";
import type { GitRepository, GitRepositoryWebhooks } from "./types";
import type { GitProviderAccess } from "./capabilities";
import { filterTreeEntries } from "./access";
import {
  instanceProject,
  withInstanceConnection,
  type InstanceRequest,
  type InstanceConnection,
} from "./instance-client";
import type { ExecutionContext } from "../../../context";

export interface InstanceRepositoryReader extends Pick<
  GitRepository,
  | "branch"
  | "branches"
  | "commit"
  | "head"
  | "revision"
  | "commits"
  | "compare"
  | "file"
  | "fileUrl"
> {
  files(path: string, branch?: string, signal?: AbortSignal): Promise<GitHubFileContent[]>;
  tree(
    branch?: string,
    options?: { requireComplete?: boolean; signal?: AbortSignal },
  ): ReturnType<GitRepository["tree"]>;
}

export interface InstanceProtocol {
  definition: GitProviderDefinition;
  cloneUsername?(request: InstanceRequest): Promise<string>;
  list(request: InstanceRequest, connection: InstanceConnection): Promise<GitRepositorySummary[]>;
  info(request: InstanceRequest, ref: GitRepositoryRef): Promise<GitRepositoryInfo>;
  reader(request: InstanceRequest, ref: GitRepositoryRef): InstanceRepositoryReader;
  hooks(org: string, ref: GitRepositoryRef, authorize: () => Promise<void>): GitRepositoryWebhooks;
}

/** Probe project access once and bind subsequent reads to the same origin and token. */
export function connectRepository(
  protocol: InstanceProtocol,
  org: string,
  ref: GitRepositoryRef,
  origin: string,
  allowHostCli = true,
) {
  return withInstanceConnection(
    protocol.definition,
    org,
    origin,
    async (request, connection) => ({
      info: await protocol.info(request, ref),
      request,
      token: connection.token,
      source: connection.source,
    }),
    { anonymous: true, allowHostCli },
  );
}

export function bindInstanceRepository(
  protocol: InstanceProtocol,
  access: GitProviderAccess,
  ctx: ExecutionContext,
  ref: GitRepositoryRef,
): GitRepository {
  const { name } = protocol.definition;
  const { origin } = instanceProject(protocol.definition, ref);
  const target = { owner: ref.namespace, repo: ref.name };
  async function assertAccess(operation: "list" | "read" | "write" = "read") {
    if (!ctx.organizationId || !(await access.canUse(ctx, target, operation)))
      throw new AppError(
        "You do not have access to this " + name + " repository.",
        403,
        "GIT_ACCESS_DENIED",
      );
  }
  const open = () => connectRepository(protocol, ctx.organizationId, ref, origin);
  let connection: ReturnType<typeof open> | undefined;
  async function connect() {
    await assertAccess();
    return (connection ??= open());
  }
  const read = protocol.reader(
    async (path, params, init) => (await connect()).request(path, params, init),
    ref,
  );
  async function authorized(raw: string, tier: "content" | "content-tree") {
    const path = normalizeRepoPath(raw);
    if (path === null) throw new AppError("Invalid repository path", 400);
    const { ok, readPaths } = await access.checkSource(ctx, target, tier, path);
    if (!ok) throw new AppError("File not found", 404);
    return { path, readPaths };
  }
  const treeEntry = (entry: { path: string; type: string }) => ({
    path: entry.path,
    isDirectory: entry.type === "dir",
  });
  return {
    ...read,
    ref,
    assertAccess,
    latestCommit: read.commit,
    async info(options) {
      const { info } = await connect();
      if (!options?.withBranches) return info;
      const { branches, hasMore } = await read.branches();
      return {
        ...info,
        branches: branches.map(({ name }) => ({ name })),
        branches_has_more: hasMore,
      };
    },
    async readFile(raw, branch) {
      return read.file((await authorized(raw, "content")).path, branch);
    },
    async browseFiles(raw = "", branch) {
      const { path, readPaths } = await authorized(raw, "content-tree");
      return filterTreeEntries(await read.files(path, branch), readPaths, treeEntry);
    },
    async browseTree(branch) {
      const { readPaths } = await authorized("", "content-tree");
      return filterTreeEntries(await read.tree(branch), readPaths, treeEntry);
    },
    webhooks: protocol.hooks(ctx.organizationId, ref, () => assertAccess("write")),
  };
}
