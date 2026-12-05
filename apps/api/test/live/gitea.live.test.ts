import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { env } from "@repo/platform/engine/config/env";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { assembleGitClone } from "@repo/adapters";
import { createCredential } from "@repo/platform/engine/modules/credentials/credential.service";
import { getGitProvider } from "@repo/platform/engine/modules/git/provider";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { gitDependencies } from "@repo/platform/engine/modules/git/git.operations";
import { ensureSharedWebhook } from "@repo/platform/engine/modules/projects/project-git-webhook";
import { registerWebhookProvider } from "@repo/platform/engine/modules/webhooks/webhook.service";
import { giteaWebhookProvider } from "../../src/modules/gitea/gitea.webhook";
import { webhookRoutes } from "../../src/modules/webhooks/webhook.routes";
import { seedOrg, seedProject } from "../helpers/seed";

const deployed = vi.hoisted(() => vi.fn().mockResolvedValue({ skipped: true }));
vi.mock("@repo/platform/engine/modules/deployments/build.service", async (original) => ({
  ...(await original<object>()),
  triggerDeployment: deployed,
}));

// A disposable Gitea on loopback must trust its TLS certificate and allow loopback callbacks.
const origin = process.env.OPENSHIP_TEST_GITEA_URL;
const token = process.env.OPENSHIP_TEST_GITEA_TOKEN;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const remove of cleanup.splice(0).reverse()) await remove();
});

it.skipIf(!origin || !token)(
  "dispatches a signed push from a private HTTPS Gitea repository",
  async () => {
    const instance = new URL(origin!);
    if (
      instance.protocol !== "https:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(instance.hostname)
    )
      throw new Error("Use a disposable HTTPS Gitea instance on loopback.");
    const fixture = async (path: string, method: string, body?: unknown) => {
      const response = await fetch(instance.origin + "/api/v1/" + path, {
        method,
        redirect: "error",
        headers: { Authorization: "token " + token, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok)
        throw new Error("Fixture repository request failed: HTTP " + response.status);
      return response;
    };
    const name = "openship-" + randomUUID();
    const created = (await (
      await fixture("user/repos", "POST", {
        name,
        private: true,
        auto_init: true,
        default_branch: "main",
      })
    ).json()) as { owner: { login: string } };
    cleanup.push(() => fixture("repos/" + created.owner.login + "/" + name, "DELETE"));
    const { organizationId, userId } = await seedOrg();
    const ctx = buildBackgroundContext({ organizationId, userId, label: "test" });
    const provider = getGitProvider("gitea");
    const input = {
      provider: "gitea",
      name: "local-gitea",
      selector: instance.origin,
      values: { apiToken: token! },
    };
    const previous = env.CLOUD_MODE;
    try {
      env.CLOUD_MODE = true;
      await expect(createCredential(organizationId, input)).rejects.toThrow();
      env.CLOUD_MODE = false;
      await createCredential(organizationId, input);
    } finally {
      env.CLOUD_MODE = previous;
    }
    const repo = (await provider.listRepositories(ctx))!.find((row) => row.name === name)!;
    expect(repo.owner).toBe("@" + instance.host + "/" + created.owner.login);
    const ref = { provider: provider.id, namespace: repo.owner, name: repo.name };
    const source = provider.repository(ctx, ref);
    expect(await source.info({ withBranches: true })).toMatchObject({
      private: true,
      branches: [{ name: "main" }],
    });
    expect(await source.readFile("README.md", "main")).toHaveProperty("content");
    expect(await source.browseTree("main")).toContainEqual({ path: "README.md", type: "file" });
    const project = await seedProject(organizationId, {
      gitProvider: ref.provider,
      gitOwner: ref.namespace,
      gitRepo: ref.name,
      gitBranch: "main",
      autoDeploy: true,
    });
    const repoUrl = (await provider.cloneUrl(organizationId, ref))!;
    const grant = await provider.resolveCloneCredentials({
      ctx,
      owner: repo.owner,
      repo: repo.name,
      repoUrl,
      buildStrategy: "local",
      projectId: project.id,
    });
    const clone = assembleGitClone({
      repoUrl,
      gitToken: grant.token,
      gitTokenRepositories: grant.tokenRepositories,
    });
    const cwd = mkdtempSync(join(tmpdir(), "openship-checkout-"));
    const git = (...args: string[]) =>
      execFileSync("git", [...clone.credArgs, ...args], {
        cwd,
        env: { ...process.env, ...clone.env },
        stdio: "pipe",
        encoding: "utf8",
      });
    registerWebhookProvider(giteaWebhookProvider);
    const app = new Hono()
      .use("*", async (c, next) => {
        c.set("clientIp", "127.0.0.1");
        await next();
      })
      .route("/api/webhooks", webhookRoutes);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await once(server, "listening");
    const { port } = server.address() as { port: number };
    const url = "http://127.0.0.1:" + port + "/api/webhooks/gitea";
    let hook: string | null = null;
    try {
      git("clone", "--", clone.cloneUrl, ".");
      expect(git("rev-parse", "HEAD").trim()).toBe(await source.revision("main"));
      hook = await ensureSharedWebhook(ctx, project, ref, url);
      expect(await ensureSharedWebhook(ctx, project, ref, url)).toBe(hook);
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({ name: "demo", scripts: { start: "node index.js" } }),
      );
      git("add", "package.json");
      git(
        "-c",
        "user.name=OpenShip Test",
        "-c",
        "user.email=ship@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "test signed Gitea delivery",
      );
      git("push", "origin", "HEAD:main");
      const commitSha = git("rev-parse", "HEAD").trim();
      await vi.waitFor(
        () =>
          expect(deployed).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ projectId: project.id, commitSha }),
          ),
        { timeout: 30000 },
      );
      const detected = await gitDependencies.detectStack(ctx, {
        provider: "gitea",
        owner: repo.owner,
        repo: repo.name,
        branch: "main",
      });
      expect(detected).toMatchObject({ name, stack: "node" });
      expect(await source.file("package.json", "main")).toHaveProperty("content");
    } finally {
      if (hook) await source.webhooks!.delete(hook);
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);
