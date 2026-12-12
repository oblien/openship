import { beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomInt, randomUUID } from "node:crypto";
import { findPortNear } from "@repo/core/ports";
import { env } from "@repo/platform/engine/config/env";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { assembleGitClone, initPlatform, DockerRuntime } from "@repo/adapters";
import { repos } from "@repo/db";
import { resolvePlatformConfig } from "@repo/platform/engine/lib/platform-config";
import {
  createCredential,
  deleteCredential,
} from "@repo/platform/engine/modules/credentials/credential.service";
import { getGitProvider } from "@repo/platform/engine/modules/git/provider";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { getSession } from "@repo/platform/engine/modules/deployments/session-manager";
import { gitDependencies } from "@repo/platform/engine/modules/git/git.operations";
import { ensureSharedWebhook } from "@repo/platform/engine/modules/projects/project-git-webhook";
import { registerWebhookProvider } from "@repo/platform/engine/modules/webhooks/webhook.service";
import { gitlabWebhookProvider } from "../../src/modules/gitlab/gitlab.webhook";
import { giteaWebhookProvider } from "../../src/modules/gitea/gitea.webhook";
import { webhookRoutes } from "../../src/modules/webhooks/webhook.routes";
import { seedOrg, seedProject } from "../helpers/seed";

// Disposable loopback instances only. Trust the fixture CA in Node and Git.
// Gitea must have REQUIRE_SIGNIN_VIEW=true. Containerized GitLab can call back
// through its host gateway using OPENSHIP_TEST_GITLAB_CALLBACK_HOST.
let owner: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  await initPlatform(resolvePlatformConfig());
  owner = await seedOrg({ ownsHost: true });
});
for (const [id, isPrivate] of [
  ["gitea", false],
  ["gitea", true],
  ["gitlab", true],
] as const) {
  const origin = process.env[`OPENSHIP_TEST_${id.toUpperCase()}_URL`];
  const token = process.env[`OPENSHIP_TEST_${id.toUpperCase()}_TOKEN`];
  it.skipIf(!origin || !token)(
    `serves the signed push from a ${isPrivate ? "private" : "sign-in-only public"} ${id} repository`,
    async ({ onTestFinished }) => {
      const instance = new URL(origin!);
      if (
        instance.protocol !== "https:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(instance.hostname)
      )
        throw new Error("Use a disposable HTTPS Git instance on loopback.");
      const isGitea = id === "gitea";
      const fixture = async (path: string, method: string, body?: unknown) => {
        const base = isGitea ? "/api/v1/" : "/api/v4/";
        const response = await fetch(instance.origin + base + path, {
          method,
          redirect: "error",
          headers: {
            Authorization: (isGitea ? "token " : "Bearer ") + token,
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        if (!response.ok)
          throw new Error(`${id} fixture ${method} ${path} returned ${response.status}`);
        return response;
      };
      const name = "openship-" + randomUUID();
      const response = isGitea
        ? await fixture("user/repos", "POST", {
            name,
            private: isPrivate,
            auto_init: true,
            default_branch: "main",
          })
        : await fixture("projects", "POST", {
            name,
            visibility: "private",
            initialize_with_readme: true,
            default_branch: "main",
          });
      const created = await response.json();
      const namespace = isGitea ? created.owner.login : created.namespace.full_path;
      onTestFinished(async () => {
        await fixture(
          isGitea ? "repos/" + namespace + "/" + name : "projects/" + created.id,
          "DELETE",
        );
      });
      const { organizationId, userId } = owner;
      const ctx = buildBackgroundContext({ organizationId, userId, label: "test" });
      const provider = getGitProvider(id);
      const input = {
        provider: id,
        name: "local-" + id,
        selector: instance.origin,
        values: { apiToken: token! },
      };
      const previous = env.CLOUD_MODE;
      try {
        env.CLOUD_MODE = true;
        await expect(createCredential(organizationId, input)).rejects.toThrow();
        env.CLOUD_MODE = false;
        const credential = await createCredential(organizationId, input);
        onTestFinished(() => deleteCredential(organizationId, credential.id));
      } finally {
        env.CLOUD_MODE = previous;
      }
      const repo = (await provider.listRepositories(ctx))!.find((row) => row.name === name)!;
      expect(repo.owner).toBe("@" + instance.host + "/" + namespace);
      const ref = { provider: provider.id, namespace: repo.owner, name: repo.name };
      const source = provider.repository(ctx, ref);
      expect(await source.info({ withBranches: true })).toMatchObject({
        private: isPrivate,
        branches: [{ name: "main" }],
      });
      expect(await source.readFile("README.md", "main")).toHaveProperty("content");
      expect(await source.browseTree("main")).toContainEqual(
        expect.objectContaining({ path: "README.md", type: "file" }),
      );
      const project = await seedProject(organizationId, {
        gitProvider: ref.provider,
        gitOwner: ref.namespace,
        gitRepo: ref.name,
        gitBranch: "main",
        gitUrl: repo.html_url + ".git",
        slug: name,
        framework: "docker",
        buildKind: "dockerfile",
        sourceKind: "git",
        hasBuild: true,
        hasServer: true,
        port: 8080,
        hostPort: await findPortNear(randomInt(21000, 29000)),
        runtimeMode: "docker",
        routeStrategy: "loopback-port",
        autoDeploy: true,
      });
      const runtime = await DockerRuntime.create({ transport: "socket" });
      onTestFinished(async () => {
        try {
          for (const container of await runtime.listProjectContainerIds(project.id)) {
            await runtime.destroy(container);
          }
          const latest = await repos.deployment.findLatestByProject(project.id);
          if (latest?.imageRef) await runtime.removeImage(latest.imageRef);
          await runtime.removeNetwork(project.slug);
        } finally {
          await runtime.dispose();
        }
      });
      const repoUrl = (await provider.cloneUrl(organizationId, ref))!;
      const anonymous = await fetch(repoUrl + "/info/refs?service=git-upload-pack", {
        redirect: "manual",
      });
      expect([401, 403, 404]).toContain(anonymous.status);
      await anonymous.body?.cancel();
      const grant = await provider.resolveCloneCredentials({
        ctx,
        owner: repo.owner,
        repo: repo.name,
        repoUrl,
        buildStrategy: "server",
        allowApiHostFallback: true,
        projectId: project.id,
      });
      expect(grant.token === token).toBe(true);
      expect(grant.tokenRepositories).toEqual([name]);
      expect(grant.apiHostFallback).toBeUndefined();
      const clone = assembleGitClone({
        repoUrl,
        gitToken: grant.token,
        gitTokenRepositories: grant.tokenRepositories,
      });
      const cwd = mkdtempSync(join(tmpdir(), "openship-checkout-"));
      onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
      const git = (...args: string[]) =>
        execFileSync("git", [...clone.credArgs, ...args], {
          cwd,
          env: { ...process.env, ...clone.env },
          stdio: "pipe",
          timeout: 30000,
          encoding: "utf8",
        });
      registerWebhookProvider(isGitea ? giteaWebhookProvider : gitlabWebhookProvider);
      const app = new Hono()
        .use("*", async (c, next) => {
          c.set("clientIp", "127.0.0.1");
          await next();
        })
        .route("/api/webhooks", webhookRoutes);
      const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
      onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
      if (!server.listening) await once(server, "listening");
      const { port } = server.address() as { port: number };
      const callbackHost =
        (!isGitea && process.env.OPENSHIP_TEST_GITLAB_CALLBACK_HOST) || "127.0.0.1";
      const url = `http://${callbackHost}:${port}/api/webhooks/${id}`;
      let hook: string | null = null;
      try {
        git("clone", "--", clone.cloneUrl, ".");
        const initialSha = git("rev-parse", "HEAD").trim();
        expect(initialSha).toBe(await source.revision("main"));
        hook = await ensureSharedWebhook(ctx, project, ref, url);
        expect(await ensureSharedWebhook(ctx, project, ref, url)).toBe(hook);
        writeFileSync(
          join(cwd, "Dockerfile"),
          'FROM busybox:1.37\nCOPY index.html /www/index.html\nEXPOSE 8080\nCMD ["httpd","-f","-p","8080","-h","/www"]\n',
        );
        writeFileSync(join(cwd, "index.html"), name);
        git("add", "Dockerfile", "index.html");
        git(
          "-c",
          "user.name=OpenShip Test",
          "-c",
          "user.email=ship@example.test",
          "commit",
          "-m",
          "test signed push",
        );
        git("push", "origin", "HEAD:main");
        const commitSha = git("rev-parse", "HEAD").trim();
        const latest = await vi.waitUntil(
          async () => {
            const row = await repos.deployment.findLatestByProject(project.id);
            // GitLab can finish processing the fixture README after the hook is installed.
            // Wait past only that known setup push. Any other unexpected SHA must fail.
            if (!row || row.commitSha === initialSha) return;
            const prompt = getSession(row.id)?.currentPrompt;
            if (prompt) throw new Error(`Deployment needs operator input: ${prompt.title}`);
            return ["queued", "building", "deploying"].includes(row.status) ? undefined : row;
          },
          { timeout: 150000, interval: 500 },
        );
        expect(latest.commitSha).toBe(commitSha);
        expect(latest.status, latest.errorMessage ?? undefined).toBe("ready");
        const inspection = await runtime.docker.getContainer(latest.containerId!).inspect();
        const publishedPort = inspection.NetworkSettings.Ports["8080/tcp"]?.[0]?.HostPort;
        expect(publishedPort).toBeTruthy();
        await expect
          .poll(
            async () => {
              const response = await fetch(`http://127.0.0.1:${publishedPort}`).catch(() => null);
              return response?.ok ? response.text() : null;
            },
            { timeout: 15000 },
          )
          .toBe(name);
        const detected = await gitDependencies.detectStack(ctx, {
          provider: id,
          owner: repo.owner,
          repo: repo.name,
          branch: "main",
        });
        expect(detected).toMatchObject({ name, stack: "docker", port: 8080 });
      } finally {
        if (hook) await source.webhooks!.delete(hook);
      }
    },
  );
}
