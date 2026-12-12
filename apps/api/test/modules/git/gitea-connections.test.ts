import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import { assembleGitClone } from "@repo/adapters";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { createCredential } from "@repo/platform/engine/modules/credentials/credential.service";
import { createGitReader } from "@repo/platform/engine/modules/deployments/project-reader";
import { getGitProvider, repositoryWebhooks } from "@repo/platform/engine/modules/git/provider";
import { seedOrg } from "../../helpers/seed";

const send = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/safe-fetch", () => ({ safeFetch: send }));

const adapter = getGitProvider("gitea");
const host = "git.example.com";
const ref = { provider: adapter.id, namespace: "@" + host + "/team", name: "widgets" };
const project = {
  id: 30,
  owner: { login: "team" },
  name: "widgets",
  full_name: "team/widgets",
  private: true,
  default_branch: "main",
  clone_url: "https://wrong.example.com/team/widgets.git",
};
const repoUrl = "https://git.example.com/team/widgets.git";
const sha = "a".repeat(40);
const branch = { name: "feat/new", protected: false, commit: { id: sha } };
const file = {
  path: "src/app.js",
  name: "app.js",
  type: "file",
  sha,
  encoding: "base64",
  content: Buffer.from("test").toString("base64"),
  size: 4,
};
const directory = [
  { path: "src", name: "src", type: "dir", sha, size: 0 },
  { path: ".env", name: ".env", type: "file", sha, size: 75 },
];

async function connect(organizationId: string, selector = host) {
  const token = randomUUID();
  await createCredential(organizationId, {
    provider: adapter.id,
    name: selector,
    selector: "https://" + selector,
    values: { apiToken: token },
  });
  return token;
}

const respond = (body: unknown, status = 200) => ({
  ok: status === 200,
  status,
  text: async () => JSON.stringify(body),
});
beforeEach(() => {
  send.mockReset().mockImplementation(async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    switch (pathname.replace(/^\/api\/v1\//, "")) {
      case "user":
        return respond({ login: "deploy-bot" });
      case "user/repos":
        return respond(searchParams.get("page") === "2" ? [] : [project]);
      case "repos/team/widgets":
        return respond(project);
      case "repos/team/widgets/branches":
        return respond([branch]);
      case "repos/team/widgets/branches/feat%2Fnew":
        return respond(branch);
      case "repos/team/widgets/git/commits/main":
      case "repos/team/widgets/git/commits/HEAD":
      case "repos/team/widgets/git/commits/" + "b".repeat(40):
      case "repos/team/widgets/git/commits/feat%2Fnew":
        return respond({ sha });
      case "repos/team/widgets/commits":
        return respond([
          {
            sha,
            commit: { message: "Update", author: { name: "Sam", date: "2026-01-02" } },
          },
        ]);
      case "repos/team/widgets/contents":
        return respond(directory);
      case "repos/team/widgets/contents/src/app.js":
        return respond(file);
      case "repos/team/widgets/git/trees/" + sha: {
        const page = Number(searchParams.get("page"));
        return respond({
          page,
          total_count: 3,
          truncated: page === 1,
          tree:
            page === 1
              ? [{ type: "tree", path: "src" }]
              : [
                  { type: "blob", path: "src/app.js" },
                  { type: "blob", path: ".env" },
                ],
        });
      }
      default:
        return respond({}, 404);
    }
  });
});

it("keeps identically named projects on two hosts separate and provides usable repository reads", async () => {
  const ctx = buildBackgroundContext({ ...(await seedOrg()), label: "test" });
  expect(await adapter.listRepositories(ctx)).toBeNull();
  await connect(ctx.organizationId);
  await connect(ctx.organizationId, "other.example.com");
  const catalog = await adapter.listRepositories(ctx);
  expect(catalog?.map((repo) => repo.full_name).sort()).toEqual([
    "@" + host + "/team/widgets",
    "@other.example.com/team/widgets",
  ]);
  expect(await adapter.grantResources(ctx, "repository", ref.namespace)).toEqual([
    { id: "@" + host + "/team/widgets", label: "@" + host + "/team/widgets", meta: { visibility: "private" } },
  ]);
  const repository = adapter.repository(ctx, ref);
  expect(await repository.info({ withBranches: true })).toMatchObject({
    full_name: "@" + host + "/team/widgets",
    owner: ref.namespace,
    clone_url: repoUrl,
    branches: [{ name: branch.name }],
  });
  expect(await repository.head(branch.name)).toBe(sha);
  expect(await repository.branch("missing")).toBeNull();
  expect(await repository.revision(branch.name)).toBe(sha);
  expect(await repository.commits(branch.name)).toMatchObject([
    { sha, message: "Update", author: "Sam" },
  ]);
  const reader = createGitReader(repository, branch.name);
  expect(await reader.readText(file.path)).toBe("test");
  expect(await reader.listTree()).toEqual([
    { path: "src", type: "dir" },
    { path: "src/app.js", type: "file" },
    { path: ".env", type: "file" },
  ]);
  expect(send.mock.calls.some(([url]) => new URL(url).pathname.endsWith("/commits") && new URL(url).searchParams.get("sha") === branch.name)).toBe(true);
  expect(await adapter.connections.strategy()).toBe("none");
  expect(repositoryWebhooks(ctx, ref)).toBeDefined();
});

it("keeps a healthy connection available when a different instance goes offline", async () => {
  const ctx = buildBackgroundContext({ ...(await seedOrg()), label: "test" });
  await connect(ctx.organizationId);
  await connect(ctx.organizationId, "other.example.com");
  send.mockResolvedValueOnce(respond({}, 503));
  expect(await adapter.listRepositories(ctx)).toHaveLength(1);
  send.mockResolvedValueOnce(respond({}, 503));
  await expect(adapter.listRepositories(ctx, ref.namespace)).rejects.toMatchObject({
    statusCode: 503,
  });
  send.mockResolvedValueOnce(respond({}, 401));
  expect(await adapter.listRepositories(ctx, ref.namespace)).toBeNull();
});

it("rejects a partial tree and an unexpected revision instead of continuing deployment", async () => {
  const ctx = buildBackgroundContext({ ...(await seedOrg()), label: "test" });
  await connect(ctx.organizationId);
  const repository = adapter.repository(ctx, ref);
  await repository.info();
  send.mockResolvedValueOnce(respond({ page: 1, total_count: 3, tree: [], truncated: true }));
  await expect(repository.tree(sha)).rejects.toMatchObject({ code: "GITEA_RESPONSE_INVALID" });
  await expect(repository.revision("b".repeat(40))).rejects.toMatchObject({
    code: "GITEA_RESPONSE_INVALID",
  });
});

it("scope-checks the same login and canonical URL for server clones and pinned builds", async () => {
  const ctx = buildBackgroundContext({ ...(await seedOrg()), label: "test" });
  const token = await connect(ctx.organizationId);
  const source = {
    ctx,
    projectId: "test",
    owner: ref.namespace,
    repo: ref.name,
    repoUrl,
    buildStrategy: "server" as const,
    commit: sha,
    signal: new AbortController().signal,
  };
  const grant = await adapter.resolveCloneCredentials(source);
  expect(grant).toEqual({
    token,
    tokenRepositories: [ref.name],
    tokenIdentity: { username: "deploy-bot", repoUrl },
  });
  const invocation = assembleGitClone({
    repoUrl,
    gitToken: grant.token,
    gitTokenRepositories: grant.tokenRepositories,
    gitTokenIdentity: grant.tokenIdentity,
  });
  expect(invocation.cloneUrl).toBe(repoUrl);
  expect(invocation.gitEnv).toContain("deploy-bot");
  expect(await adapter.buildCheckout!(source)).toEqual({
    method: "git",
    url: repoUrl,
    commit: sha,
    auth: { username: "deploy-bot", token },
  });
  send.mockClear();
  await expect(adapter.buildCheckout!({ ...source, commit: "main" })).rejects.toThrow("SHA");
  await expect(adapter.buildCheckout!({ ...source, repoUrl: project.clone_url })).rejects.toThrow(
    "origin",
  );
  await expect(
    adapter.resolveCloneCredentials({ ...source, repoUrl: repoUrl + "?query" }),
  ).rejects.toThrow("origin");
  const other = buildBackgroundContext({ ...(await seedOrg()), label: "test" });
  await expect(adapter.buildCheckout!({ ...source, ctx: other })).rejects.toMatchObject({
    code: "GITEA_CONNECTION_REQUIRED",
  });
  expect(send).not.toHaveBeenCalled();
  send
    .mockResolvedValueOnce(respond(project))
    .mockResolvedValueOnce(respond({ login: "unsafe\nvalue" }));
  await expect(adapter.buildCheckout!(source)).rejects.toMatchObject({
    statusCode: 502,
  });
});

it("filters the browse tree and file reads by host-specific source grants", async () => {
  const owner = await seedOrg();
  const member = await seedOrg();
  await connect(owner.organizationId);
  await connect(owner.organizationId, "other.example.com");
  await db.insert(schema.member).values({
    id: randomUUID(),
    organizationId: owner.organizationId,
    userId: member.userId,
    role: "restricted",
  });
  const ctx = buildBackgroundContext({
    organizationId: owner.organizationId,
    userId: member.userId,
    label: "scoped",
  });
  const repository = adapter.repository(ctx, ref);
  await expect(repository.info()).rejects.toMatchObject({ code: "GIT_ACCESS_DENIED" });
  await repos.resourceGrant.upsert({
    resourceType: "gitea_repository",
    organizationId: owner.organizationId,
    userId: member.userId,
    resourceId: "@" + host + "/team/widgets",
    permissions: ["read"],
    grantedByUserId: owner.userId,
    scope: { v: 1, read: { paths: ["src/**"] } },
  });
  expect(await adapter.listRepositories(ctx)).toMatchObject([{ owner: ref.namespace }]);
  expect(await repository.browseTree()).toEqual([
    { path: "src", type: "dir" },
    { path: "src/app.js", type: "file" },
  ]);
  expect(await repository.browseFiles()).toMatchObject([{ path: "src", type: "dir" }]);
  expect(await repository.readFile(file.path, "main")).toMatchObject({ content: "test" });
  send.mockClear();
  await expect(repository.readFile(".env", "main")).rejects.toMatchObject({ statusCode: 404 });
  await expect(repository.readFile("src/../.env", "main")).rejects.toMatchObject({
    statusCode: 400,
  });
  expect(send).not.toHaveBeenCalled();
});
