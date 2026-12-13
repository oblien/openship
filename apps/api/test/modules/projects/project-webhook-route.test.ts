import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initPlatform, resetPlatform } from "@repo/adapters";
import { repos } from "@repo/db";
import { rotateProjectWebhookSecret } from "@repo/platform/engine/modules/github/github.service";
import type { ExecutionContext } from "@repo/platform";
import { createProjectGitOperations } from "@repo/platform/engine/modules/projects/project-git.operations";
import { canProxyProjectWebhooks } from "@repo/platform/engine/modules/projects/project-webhook-route";
import { seedDeployment, seedOrg, seedProject, setActive } from "../../helpers/seed";

const register = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/modules/github/github.service", async original => ({
  ...(await original<Record<string, unknown>>()),
  resolveWebhookStrategy: async () => "domain",
  registerWebhook: register,
}));

describe("auto-deploy on a desktop-controlled remote server", () => {
  beforeAll(() => initPlatform({ target: "desktop", runtime: "docker" }));
  afterAll(() => resetPlatform());
  it("refuses both a new domain and a stale saved endpoint before registering with GitHub", async () => {
    const ctx = (await seedOrg()) as ExecutionContext;
    const remote = await repos.server.create({ organizationId: ctx.organizationId, sshHost: "192.0.2.15" });
    const project = await seedProject(ctx.organizationId, {
      gitProvider: "github", gitOwner: "acme", gitRepo: "web", autoDeploy: false,
    });
    const deployment = await seedDeployment(project, { meta: { deployTarget: "server", serverId: remote.id } });
    await setActive(project.id, deployment.id);
    const domain = "hooks.example.test";
    await repos.domain.create({ hostname: domain, projectId: project.id, domainType: "custom", verified: true });
    const operations = createProjectGitOperations(vi.fn());
    await expect(operations.setWebhookDomain(ctx, project.id, { domain })).rejects.toThrow(/same server/);
    expect((await repos.project.findById(project.id))?.webhookDomain).toBeNull();
    await repos.project.update(project.id, { webhookDomain: domain, webhookId: "123" });
    await expect(rotateProjectWebhookSecret(ctx, project.id)).rejects.toThrow(/same server/);
    await expect(operations.setAutoDeploy(ctx, project.id, { enabled: true })).rejects.toThrow(/same server/);
    expect(register).not.toHaveBeenCalled();
    expect((await repos.project.findById(project.id))?.autoDeploy).toBe(false);
    await operations.setWebhookDomain(ctx, project.id, { domain: null });
    expect((await repos.project.findById(project.id))?.webhookDomain).toBeNull();
  });

  it("keeps the controller's own This Server destination eligible", async () => {
    const ctx = await seedOrg({ ownsHost: true });
    const server = await repos.server.create({ organizationId: ctx.organizationId, sshHost: "127.0.0.1", isLocal: true });
    const project = await seedProject(ctx.organizationId);
    const dep = await seedDeployment(project, { meta: { deployTarget: "server", serverId: server.id } });
    expect(await canProxyProjectWebhooks({ ...project, activeDeploymentId: dep.id })).toBe(true);
  });
});
