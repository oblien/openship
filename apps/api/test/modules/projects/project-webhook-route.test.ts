import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initPlatform, resetPlatform } from "@repo/adapters";
import { repos } from "@repo/db";
import { getGitProvider } from "@repo/platform/engine/modules/git/provider";
import { rotateProjectWebhookSecret } from "@repo/platform/engine/modules/github/github.service";
import type { ExecutionContext } from "@repo/platform";
import { createProjectGitOperations } from "@repo/platform/engine/modules/projects/project-git.operations";
import { canProxyProjectWebhooks } from "@repo/platform/engine/modules/projects/project-webhook-route";
import { seedDeployment, seedOrg, seedProject, setActive } from "../../helpers/seed";

const { register, update, route, strategy } = vi.hoisted(() => ({
  register: vi.fn(),
  update: vi.fn(),
  route: vi.fn(),
  strategy: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/domains/project-route.service", async original => ({
  ...(await original<Record<string, unknown>>()),
  reapplyProjectLiveRoutes: route,
}));
describe("project webhook delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    route.mockReset();
    strategy.mockImplementation(async project => project.webhookDomain ? "domain" : "repo");
    route.mockImplementation(async (_project, _previous, { webhookEdit }) => ({
      appliedHostnames: new Set([webhookEdit.hostname]),
    }));
    register.mockResolvedValue({ id: "456", events: ["push"] });
    update.mockResolvedValue(undefined);
  });
  beforeAll(async () => {
    await initPlatform({ target: "desktop", runtime: "docker" });
    const github = getGitProvider("github");
    const repository = github.repository.bind(github);
    vi.spyOn(github.connections, "strategy").mockImplementation(strategy);
    vi.spyOn(github, "repository").mockImplementation((...args) => ({
      ...repository(...args),
      webhooks: { register, setActive: update, delete: vi.fn() },
    }));
  });
  afterAll(() => {
    vi.restoreAllMocks();
    resetPlatform();
  });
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
    expect(route).toHaveBeenCalledWith(expect.anything(), [], expect.objectContaining({
      webhookEdit: { hostname: domain, enabled: false },
    }));
  });

  it("clears an obsolete domain after switching to an uploaded source", async () => {
    const ctx = (await seedOrg()) as ExecutionContext;
    const hostname = "previous.example.test";
    const project = await seedProject(ctx.organizationId, { gitProvider: "upload", webhookDomain: hostname });
    const deployment = await seedDeployment(project, { meta: { deployTarget: "local" } });
    await setActive(project.id, deployment.id);
    await repos.domain.create({ hostname, projectId: project.id, domainType: "custom", verified: true });

    await createProjectGitOperations(vi.fn()).setWebhookDomain(ctx, project.id, { domain: null });

    expect(route).toHaveBeenCalledWith(expect.anything(), [], expect.objectContaining({
      webhookEdit: { hostname, enabled: false },
    }));
    expect(register).not.toHaveBeenCalled();
    expect((await repos.project.findById(project.id))?.webhookDomain).toBeNull();
  });

  async function activeHook() {
    const ctx = (await seedOrg()) as ExecutionContext;
    const oldDomain = "old-" + ctx.userId + ".example.test";
    const newDomain = "new-" + ctx.userId + ".example.test";
    const project = await seedProject(ctx.organizationId, {
      gitProvider: "github", gitOwner: "acme", gitRepo: "site", autoDeploy: true,
      webhookDomain: oldDomain, webhookId: "123",
    });
    const deployment = await seedDeployment(project, { meta: { deployTarget: "local" } });
    await setActive(project.id, deployment.id);
    for (const hostname of [oldDomain, newDomain])
      await repos.domain.create({ hostname, projectId: project.id, domainType: "custom", verified: true });
    const ops = createProjectGitOperations(vi.fn());
    return {
      newDomain, oldDomain,
      change: (domain: string | null) => ops.setWebhookDomain(ctx, project.id, { domain }),
      saved: () => repos.project.findById(project.id),
    };
  }

  it("updates the live repository hook when switching a domain", async () => {
    const { change, oldDomain, newDomain, saved } = await activeHook();
    await change(newDomain);
    expect(route.mock.calls.map(call => call[2].webhookEdit)).toEqual([
      { hostname: newDomain, enabled: true }, { hostname: oldDomain, enabled: false },
    ]);
    expect(register).toHaveBeenCalledExactlyOnceWith({
      url: `https://${newDomain}/_openship/hooks/github`, projectId: expect.any(String),
    });
    expect(update).toHaveBeenCalledWith("123", false);
    expect(await saved()).toMatchObject({ webhookDomain: newDomain, webhookId: "456", autoDeploy: true });
  });

  it("falls back to the public controller when clearing an active domain", async () => {
    const { change, saved } = await activeHook();
    await change(null);
    expect(register).toHaveBeenCalledWith({ url: undefined, projectId: expect.any(String) });
    expect(await saved()).toMatchObject({ webhookDomain: null, webhookId: "456", autoDeploy: true });
  });

  it("keeps the saved domain if clearing the proxy fails", async () => {
    const { change, oldDomain, saved } = await activeHook();
    route.mockResolvedValueOnce({ appliedHostnames: new Set() });
    await expect(change(null)).rejects.toThrow(/could not update/i);
    expect(register).not.toHaveBeenCalled();
    expect((await saved())?.webhookDomain).toBe(oldDomain);
  });

  it("refuses to remove the last working endpoint while auto-deploy is enabled", async () => {
    const { change, oldDomain, saved } = await activeHook();
    strategy.mockResolvedValueOnce("none");
    await expect(change(null)).rejects.toThrow(/disable auto-deploy/);
    expect(route).not.toHaveBeenCalled();
    expect((await saved())?.webhookDomain).toBe(oldDomain);
  });

  it("restores the previous proxy on provider failure", async () => {
    const { change, oldDomain, newDomain, saved } = await activeHook();
    register.mockResolvedValueOnce({ id: null, events: [] });
    await expect(change(newDomain)).rejects.toThrow(/register the webhook/);
    expect(route.mock.calls.slice(-2).map(call => call[2].webhookEdit)).toEqual([
      { hostname: oldDomain, enabled: true }, { hostname: newDomain, enabled: false },
    ]);
    expect(await saved()).toMatchObject({ webhookDomain: oldDomain, webhookId: "123" });
  });

  it("keeps the controller's own This Server destination eligible", async () => {
    const ctx = await seedOrg({ ownsHost: true });
    const server = await repos.server.create({ organizationId: ctx.organizationId, sshHost: "127.0.0.1", isLocal: true });
    const project = await seedProject(ctx.organizationId);
    const dep = await seedDeployment(project, { meta: { deployTarget: "server", serverId: server.id } });
    expect(await canProxyProjectWebhooks({ ...project, activeDeploymentId: dep.id })).toBe(true);
  });
});
