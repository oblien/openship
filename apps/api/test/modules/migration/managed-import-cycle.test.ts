import "../jobs/_env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ cloud: true, ensure: vi.fn(), discover: vi.fn(), runtime: vi.fn(), build: vi.fn(), teardown: vi.fn() }));
vi.mock("@repo/platform/engine/config/env", async load => {
  const actual = await load<typeof import("@repo/platform/engine/config/env")>();
  return { ...actual, env: { ...actual.env, get CLOUD_MODE() { return h.cloud; } } };
});
vi.mock("@repo/platform/engine/lib/cloud-docker-workspace", async load => ({
  ...await load<typeof import("@repo/platform/engine/lib/cloud-docker-workspace")>(), ensureCloudWorkspaceHost: h.ensure,
}));
vi.mock("@repo/platform/engine/lib/cloud-workspace-access", async load => ({
  ...await load<typeof import("@repo/platform/engine/lib/cloud-workspace-access")>(), assertManagedServerCanWork: async () => {},
}));
vi.mock("@repo/platform/engine/modules/migration/docker-inspect.service", async load => ({
  ...await load<typeof import("@repo/platform/engine/modules/migration/docker-inspect.service")>(), discoverServerStack: h.discover,
}));
vi.mock("@repo/platform/engine/modules/migration/migration-runtime", async load => ({
  ...await load<typeof import("@repo/platform/engine/modules/migration/migration-runtime")>(), createMigrationDockerRuntime: h.runtime,
}));
vi.mock("@repo/platform/engine/modules/deployments/build.service", async load => ({
  ...await load<typeof import("@repo/platform/engine/modules/deployments/build.service")>(), requestBuildAccess: h.build,
}));
vi.mock("@repo/platform/engine/modules/projects/project-teardown", async load => ({
  ...await load<typeof import("@repo/platform/engine/modules/projects/project-teardown")>(), teardownProject: h.teardown,
}));

import { db, repos, schema } from "@repo/db";
import { FREE_DOMAIN_SUFFIX, planLimits } from "@repo/core";
import { eq } from "drizzle-orm";
import { Readable } from "node:stream";
import { DockerRuntime, scopedVolumeName } from "@repo/adapters";
import { DockerBackupExecutor } from "../../../../../packages/adapters/src/backup/executors/docker";
import type { ExecutionContext } from "@repo/platform";
import { migrationOrchestrator } from "@repo/platform/engine/modules/migration/migration.orchestrator";
import { seedOrg, seedDeployment, seedProject, seedService } from "../../helpers/seed";
import { encryptSecretField } from "@repo/platform/engine/lib/credential-encryption";

let ctx: ExecutionContext, sourceId: string, targetId: string, workspaceId: string;
let events: string[], running: Set<string>;
let sourceVolume: string | undefined;
let sourceContainers: { Id: string; Mounts: { Name: string; RW: boolean }[] }[];
const runningId = "original-web", dormantId = "original-worker";
const terminal = ["awaiting_cutover", "partial", "succeeded", "rolled_back", "failed"];

async function settled(id: string) {
  for (let tries = 0; tries < 200; tries++) {
    const row = await repos.dockerMigrationRun.findById(id);
    if (row?.executionFinishedAt && terminal.includes(row.status)) return row;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const row = await repos.dockerMigrationRun.findById(id);
  throw new Error(`Migration did not settle: ${JSON.stringify({ status: row?.status, error: row?.errorMessage, events })}`);
}
const begin = () => migrationOrchestrator.begin(ctx, {
  organizationId: ctx.organizationId, sourceServerId: sourceId, targetServerId: targetId,
  projectName: "Imported application", serviceNames: ["web", "worker"],
  serviceContainerIds: [runningId, dormantId], transferMode: "stream", killOriginals: false,
});

beforeEach(async () => {
  vi.resetAllMocks();
  h.cloud = true;
  events = []; running = new Set([runningId]);
  sourceVolume = undefined;
  sourceContainers = [];
  const targetVolumes = new Map<string, { Labels: Record<string, string> }>();
  ctx = await seedOrg() as ExecutionContext;
  const workspace = await repos.cloudWorkspace.create({ organizationId: ctx.organizationId, name: "Destination" });
  workspaceId = workspace.id;
  await db.update(schema.cloudWorkspace).set({ planTierId: "hobby" }).where(eq(schema.cloudWorkspace.id, workspaceId));
  targetId = (await repos.server.findByWorkspace(workspaceId, ctx.organizationId))!.id;
  sourceId = (await repos.server.create({ organizationId: ctx.organizationId, purpose: "migration_source",
    sshHost: "93.184.216.34", sshAuthMethod: "password", sshPassword: encryptSecretField("fixture-password"), sshHostKey: "fixture-key" })).id;
  h.ensure.mockImplementation(async () => {
    events.push("ensure");
    expect(running.has(runningId)).toBe(true);
    expect((await repos.cloudWorkspace.findById(workspaceId))?.activity?.scope).toMatch(/^migration:/);
    return "fixture-provider-vm";
  });
  h.discover.mockImplementation(async (id, org) => {
    expect(id).toBe(sourceId); expect(org).toBe(ctx.organizationId);
    return { services: [["web", runningId], ["worker", dormantId]].map(([name, containerId]) => ({
      name, containerId, image: "busybox:1.37", imageId: "fixture-image", source: "container",
      running: running.has(containerId!), ports: [], networks: [], dependsOn: [], warnings: [],
      volumes: name === "web" && sourceVolume ? [{ type: "volume", source: sourceVolume, target: "/data", rw: true }] : [],
      env: { TOKEN: "fixture-app-secret" },
    })), groups: [], openshipProjects: [], warnings: [] };
  });
  h.runtime.mockImplementation(async (id, org) => {
    expect([sourceId, targetId]).toContain(id); expect(org).toBe(ctx.organizationId);
    const source = id === sourceId;
    return Object.setPrototypeOf({
      name: "docker", assertReachable: async () => {}, assertBackupAccess: async () => {},
      imageExistsLocally: async () => false, // Transfer itself is covered by the real SSH/Cloud E2E.
      inspectContainer: async (containerId: string) => ({ id: containerId, state: running.has(containerId) ? "running" : "exited" }),
      stop: async (containerId: string) => { events.push(`stop:${containerId}`); running.delete(containerId); },
      start: async (containerId: string) => { events.push(`start:${containerId}`); running.add(containerId); },
      destroy: async (containerId: string) => { events.push(`destroy:${containerId}`); running.delete(containerId); },
      listProjectContainerIds: async () => source ? [runningId] : [],
      listAllContainers: async () => [], listDeploymentContainers: async () => source ? [] : [{ containerId: "target-web" }],
      dispose: async () => {},
      docker: {
        getContainer: () => ({ inspect: async () => ({
          Mounts: source && sourceVolume ? [{ Type: "volume", Name: sourceVolume, Destination: "/data" }] : [],
        }) }),
        listContainers: async () => source ? sourceContainers : [],
        getVolume: (name: string) => ({
          inspect: async () => {
            if (!targetVolumes.has(name)) throw Object.assign(new Error("Missing volume"), { statusCode: 404 });
            return targetVolumes.get(name);
          },
          remove: async () => {
            expect(source).toBe(false);
            targetVolumes.delete(name);
            events.push(`remove:${name}`);
          },
        }),
        createVolume: async (volume: { Name: string; Labels: Record<string, string> }) => {
          expect(source).toBe(false);
          targetVolumes.set(volume.Name, volume);
        },
      },
    }, DockerRuntime.prototype);
  });
  h.build.mockImplementation(async (actor, input) => {
    expect(actor.organizationId).toBe(ctx.organizationId);
    // The ordinary deployment worker must acquire its own host admission.
    expect((await repos.cloudWorkspace.findById(workspaceId))?.activity).toBeNull();
    expect(running.has(runningId)).toBe(false);
    events.push("deploy");
    const project = (await repos.project.findById(input.projectId))!;
    const deployment = await seedDeployment(project);
    await repos.project.setActiveDeployment(project.id, deployment.id);
    return { deployment_id: deployment.id };
  });
  h.teardown.mockImplementation(async (_actor, projectId) => {
    events.push("delete-draft");
    await repos.project.deleteHard(projectId);
  });
});
afterEach(() => vi.restoreAllMocks());

async function planMove() {
  const { organizationId } = ctx;
  const source = await repos.cloudWorkspace.create({ organizationId, name: "Source" });
  sourceId = (await repos.server.findByWorkspace(source.id, organizationId))!.id;
  const project = await seedProject(organizationId, { serverId: sourceId });
  const original = await seedDeployment(project, { meta: { deployTarget: "cloud", serverId: sourceId, managedWorkspaceId: source.id } });
  await repos.project.setActiveDeployment(project.id, original.id);
  const service = await seedService(project.id, { name: "web", image: "busybox:1.37", enabled: true });
  const start = () => migrationOrchestrator.begin(ctx, {
    organizationId, sourceServerId: sourceId, targetServerId: targetId, projectName: project.name,
    projectMove: { projectId: project.id, intent: "move" }, serviceNames: [], transferMode: "auto", killOriginals: false,
  });
  return { project, service, start, previous: { workspaceId: source.id, serverId: sourceId, activeDeploymentId: original.id } };
}

it("moves a Cloud project to a second plan without duplicating it or restarting the old writer", async () => {
  const { start, project, service, previous } = await planMove();
  const started = await start();
  const run = await settled(started.migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("awaiting_cutover");
  expect(run.recovery.sourceProject).toMatchObject(previous);
  expect(run.projectId).toBe(project.id);
  expect(await repos.project.findById(project.id)).toMatchObject({ serverId: targetId, workspaceId });
  expect((await repos.service.listByProject(project.id)).map(row => row.id)).toEqual([service.id]);
  expect(events).toEqual(["ensure", `stop:${runningId}`, "deploy"]);
  expect(await migrationOrchestrator.resolveCutover(run.id, ctx.organizationId, started.confirmationToken, false)).toMatchObject({ ok: true });
  expect((await repos.dockerMigrationRun.findById(run.id))?.status).toBe("succeeded");
  expect(running.has(runningId)).toBe(false);
  expect(h.teardown).not.toHaveBeenCalled();
});

it("refuses a move before placement if a service with persistent data has no source container", async () => {
  const { start, project, previous } = await planMove();
  await seedService(project.id, { name: "database", enabled: true, volumes: ["db:/data"] });
  const place = vi.spyOn(repos.dockerMigrationRun, "placeProject");
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("database");
  expect(place).not.toHaveBeenCalled();
  expect(h.build).not.toHaveBeenCalled();
  expect(events).toEqual(["ensure"]);
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
});

it("refuses a move if the container no longer has a configured mount", async () => {
  const { start, project, service, previous } = await planMove();
  await repos.service.update(service.id, { volumes: ["data:/data"] });
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("web");
  expect(events).toEqual(["ensure"]);
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
  expect(await repos.service.findById(service.id)).toMatchObject({ volumes: ["data:/data"] });
});

it("refuses a move before stopping the source if another container writes to the volume", async () => {
  const { start, project, previous } = await planMove();
  sourceVolume = scopedVolumeName(project.slug, "data");
  sourceContainers.push({ Id: "another-writer", Mounts: [{ Name: sourceVolume, RW: true }] });
  const stream = vi.spyOn(DockerBackupExecutor.prototype, "streamPath").mockRejectedValue(new Error("unexpected transfer"));
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("outside this project");
  expect(stream).not.toHaveBeenCalled();
  expect(events).toEqual(["ensure"]);
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
});

it("streams a managed volume once with an external reader while the source writer is stopped", async () => {
  const { start, project, service } = await planMove();
  await repos.service.update(service.id, { volumes: ["data:/data/"] });
  sourceVolume = scopedVolumeName(project.slug, "data");
  sourceContainers.push(
    { Id: runningId, Mounts: [{ Name: sourceVolume, RW: true }] },
    { Id: "another-reader", Mounts: [{ Name: sourceVolume, RW: false }] },
  );
  const payload = Buffer.from("fixture volume contents");
  const received: Buffer[] = [];
  vi.spyOn(DockerBackupExecutor.prototype, "streamPath").mockImplementation(async handle => {
    expect(handle.containerId).toBe(runningId);
    expect(running.has(runningId)).toBe(false);
    return { stdout: Readable.from([payload]), awaitExit: Promise.resolve({ code: 0, stderr: "" }) };
  });
  vi.spyOn(DockerBackupExecutor.prototype, "receiveStream").mockImplementation(async (handle, _, body) => {
    expect(handle.volumes).toEqual([`${sourceVolume}:/data`]);
    for await (const chunk of body) received.push(chunk);
    events.push("copied");
    return { bytesWritten: Buffer.concat(received).length };
  });
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("awaiting_cutover");
  expect(Buffer.concat(received)).toEqual(payload);
  expect(run.targetVolumes).toEqual([sourceVolume]);
  expect(events).toEqual(["ensure", `stop:${runningId}`, "copied", "deploy"]);
  expect(await repos.service.listByProject(project.id)).toMatchObject([
    { volumes: [`${sourceVolume}:/data`], namespaceVolumes: true },
  ]);
});

it("never deploys a project with an incomplete volume transfer", async () => {
  const { start, project, previous } = await planMove();
  sourceVolume = scopedVolumeName(project.slug, "data");
  vi.spyOn(DockerBackupExecutor.prototype, "streamPath").mockRejectedValue(new Error("volume read interrupted"));
  const run = await settled((await start()).migrationId);
  expect(h.build).not.toHaveBeenCalled();
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("volume read interrupted");
  expect(run.targetVolumes).toEqual([]);
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
  expect(events).toEqual(["ensure", `stop:${runningId}`, `start:${runningId}`, `remove:${sourceVolume}`]);
});

it("restores the original plan and deployment when the new release fails", async () => {
  const { start, project, previous } = await planMove();
  h.build.mockRejectedValueOnce(new Error("deployment refused"));
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("deployment refused");
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
  expect(events).toEqual(["ensure", `stop:${runningId}`, `start:${runningId}`]);
  expect(h.teardown).not.toHaveBeenCalled();
});

async function fillDestinationPlan(existing = 0) {
  const cap = planLimits("hobby").maxProjects!;
  for (let i = existing; i < cap; i++) await seedProject(ctx.organizationId, { serverId: targetId });
  expect(await repos.project.countGroupsForOrganization(ctx.organizationId, workspaceId)).toBe(cap);
}

it("refuses a full destination plan before stopping the project", async () => {
  const { start, project, previous } = await planMove();
  await fillDestinationPlan();
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("Your plan includes");
  expect(events).not.toContain(`stop:${runningId}`);
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
});

it("counts another environment of the same project only once on the target", async () => {
  const { start, project } = await planMove();
  await seedProject(ctx.organizationId, {
    groupId: project.groupId, environmentSlug: "preview", serverId: targetId,
  });
  await fillDestinationPlan(1);
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("awaiting_cutover");
  expect(await repos.project.countGroupsForOrganization(ctx.organizationId, workspaceId)).toBe(planLimits("hobby").maxProjects);
});

it("checks the moved domains against the new plan before stopping the source", async () => {
  const { start, project, previous } = await planMove();
  const neighbor = await seedProject(ctx.organizationId, { serverId: targetId });
  const limit = planLimits("hobby").freeSubdomains!;
  for (let i = 0; i < limit; i++) {
    await repos.domain.create({ projectId: neighbor.id, hostname: `existing-${i}${FREE_DOMAIN_SUFFIX}` });
  }
  await repos.domain.create({ projectId: project.id, hostname: `moving${FREE_DOMAIN_SUFFIX}` });
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("subdomains");
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
  expect(events).not.toContain(`stop:${runningId}`);
});

it("checks the destination service capacity before pausing the old plan", async () => {
  const { start, project, previous } = await planMove();
  const neighbor = await seedProject(ctx.organizationId, { serverId: targetId });
  const deployment = await seedDeployment(neighbor);
  await repos.project.setActiveDeployment(neighbor.id, deployment.id);
  for (const name of ["api", "db", "worker", "cache"]) await seedService(neighbor.id, { name, enabled: true });
  const run = await settled((await start()).migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("rolled_back");
  expect(run.errorMessage).toContain("service slots");
  expect(await repos.project.findById(project.id)).toMatchObject(previous);
  expect(events).not.toContain(`stop:${runningId}`);
});

it("refuses an operator-managed route before a move can touch either server", async () => {
  // A self-hosted project belongs to a deployment server. Import-only
  // credentials can never own a project, even during a move.
  h.cloud = false;
  sourceId = (await repos.server.create({ organizationId: ctx.organizationId, sshHost: "192.0.2.8" })).id;
  const project = await seedProject(ctx.organizationId, { serverId: sourceId });
  await repos.domain.create({
    projectId: project.id, hostname: "private.example.com", domainType: "custom",
    externalIngress: true, operatorManagedOrigin: true,
  });
  await expect(migrationOrchestrator.begin(ctx, {
    organizationId: ctx.organizationId, sourceServerId: sourceId, targetServerId: targetId,
    projectMove: { projectId: project.id, intent: "move" }, projectName: project.name,
    serviceNames: [], transferMode: "stream", killOriginals: false,
  })).rejects.toMatchObject({ code: "OPERATOR_ORIGIN_UNSUPPORTED" });
  expect(h.ensure).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  expect((await repos.project.findById(project.id))?.serverId).toBe(sourceId);
});

it("imports through the shared planner and deployment handoff, then waits for explicit cutover", async () => {
  const started = await begin();
  const run = await settled(started.migrationId);
  expect(run.status, run.errorMessage ?? run.logs ?? "").toBe("awaiting_cutover");
  expect(events.slice(0, 3)).toEqual(["ensure", `stop:${runningId}`, "deploy"]);
  expect(h.ensure).toHaveBeenCalledTimes(1);
  expect(h.build).toHaveBeenCalledTimes(1);
  expect(h.build.mock.calls[0]![1]).toMatchObject({ serverId: targetId, runtimeMode: "docker", serviceDeploymentMode: "services" });
  expect(h.build.mock.calls[0]![2]).toMatchObject({ strictServiceScope: true });
  expect(run.recovery.sourceRunningContainerIds).toEqual({ web: runningId });
  expect(running.has(runningId)).toBe(false);
  const project = await repos.project.findById(run.projectId!);
  expect(project).toMatchObject({ serverId: targetId, workspaceId });
  expect((await repos.service.listByProject(run.projectId!)).map(service => service.name).sort()).toEqual(["web", "worker"]);
  expect(await migrationOrchestrator.resolveCutover(run.id, ctx.organizationId, started.confirmationToken, false)).toMatchObject({ ok: true });
  expect((await repos.dockerMigrationRun.findById(run.id))?.status).toBe("succeeded");
  expect(events.some(event => event.startsWith("destroy:"))).toBe(false);
  // An explicit Keep retains the existing cross-server import semantics.
  expect(running).toEqual(new Set([runningId]));
});

it("leaves the source untouched if the managed host cannot be prepared", async () => {
  h.ensure.mockRejectedValueOnce(new Error("provider temporarily unavailable"));
  const run = await settled((await begin()).migrationId);
  expect(run.status).toBe("rolled_back");
  expect(run.errorMessage).toContain("provider temporarily unavailable");
  expect(h.discover).not.toHaveBeenCalled();
  expect(h.build).not.toHaveBeenCalled();
  expect(running).toEqual(new Set([runningId]));
  expect(run.projectId).toBeNull();
});

it("restores only originally running sources after deployment refusal and retries draft cleanup", async () => {
  h.build.mockRejectedValueOnce(new Error("deployment refused"));
  h.teardown.mockRejectedValueOnce(new Error("temporary database outage"));
  const started = await begin();
  const run = await settled(started.migrationId);
  expect(run.status, run.logs ?? "").toBe("rolled_back");
  expect(running).toEqual(new Set([runningId]));
  expect(events).toContain(`start:${runningId}`);
  expect(events).not.toContain(`start:${dormantId}`);
  expect(run.projectId).toBe(run.recovery.createdProjectId);
  expect((await repos.dockerMigrationRun.listInFlight()).map(row => row.id)).toContain(run.id);
  // Recovery's grace period is wall-clock admission, not part of the cleanup.
  const { db, schema, eq } = await import("@repo/db");
  await db.update(schema.dockerMigrationRun).set({ lastEventAt: new Date(Date.now() - 60_000) }).where(eq(schema.dockerMigrationRun.id, run.id));
  await migrationOrchestrator.recoverInterruptedMigrations();
  expect(h.teardown).toHaveBeenCalledTimes(2);
  expect((await repos.dockerMigrationRun.findById(run.id))?.projectId).toBeNull();
  expect((await repos.dockerMigrationRun.listInFlight()).map(row => row.id)).not.toContain(run.id);
});
