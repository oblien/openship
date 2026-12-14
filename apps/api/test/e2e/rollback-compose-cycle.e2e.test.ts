/**
 * THE COMPOSE CYCLE: `rollback()` on a multi-service project, real daemon.
 *
 * Compose is where the old design broke worst — a release stores the `"compose"`
 * marker in `image_ref`, so a restore used to try `createContainer({ Image:
 * "compose" })`. It's also where per-service tracking matters: a deploy only
 * rebuilds what changed, so an untouched service's image must be reused, not
 * rebuilt.
 *
 * This drives the real entry point over a two-service stack where only ONE
 * service changed between releases, and asserts:
 *
 *   - the plan pins BOTH services — the changed one from its own release's row,
 *     the untouched one from the earlier row that actually built it
 *     (`effectiveImagesAsOf`), even though the target release recorded no image
 *     for it;
 *   - the restore needs no repository (nothing to build);
 *   - after the restore, the changed service serves the OLD version again while
 *     the unchanged service was never disturbed.
 *
 * Same two seams as the single-app cycle test: platform/runtime LOCATION and
 * GitHub check emission. Skips without a reachable daemon — and FAILS instead
 * under RUN_DOCKER_E2E=1, which is what CI sets (see test/helpers/docker-e2e.ts).
 */

import { it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import {
  BuildLogger,
  DockerRuntime,
  NoopInfraProvider,
  createHostExecutor,
  type CommandExecutor,
} from "@repo/adapters";
import { db, eq, repos, schema } from "@repo/db";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { LOCAL_HOST_PORT_TARGET } from "@repo/platform/engine/lib/host-port-target";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";
import {
  seedOrg,
  seedProject,
  seedDeployment,
  seedService,
  seedServiceDeployment,
} from "../helpers/seed";

const BASE_IMAGE = "busybox:1.37.0";
const WEB_V1 = "openship/e2e-compose-web:bld_v1";
const WEB_V2 = "openship/e2e-compose-web:bld_v2";
const API_V1 = "openship/e2e-compose-api:bld_v1";
const SVC_PORT = 80;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

async function get(url: string, attempts = 60): Promise<string> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return (await res.text()).trim();
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} never answered: ${String(lastErr)}`);
}

describeDockerE2E("compose rollback cycle through the real entry point", () => {
  let runtime: DockerRuntime;
  let ctx: ReturnType<typeof buildBackgroundContext>;
  let project: { id: string; organizationId: string; slug: string | null };
  let web: { id: string; name: string };
  let api: { id: string; name: string };
  let ready = false;
  let webPort = 0;
  let apiPort = 0;
  let contextDir = "";

  let rollbackMod: typeof import("@repo/platform/engine/modules/deployments/rollback/index");

  const buildImage = async (tag: string, body: string) => {
    await writeFile(
      join(contextDir, "Dockerfile"),
      [
        `FROM ${BASE_IMAGE}`,
        "RUN mkdir -p /www",
        `RUN printf '%s' '${body}' > /www/version.txt`,
        `EXPOSE ${SVC_PORT}`,
        `CMD ["httpd", "-f", "-p", "${SVC_PORT}", "-h", "/www"]`,
        "",
      ].join("\n"),
    );
    const stream = await runtime.docker.buildImage(
      { context: contextDir, src: ["Dockerfile"] },
      { t: tag, labels: { "openship.project": project.id } },
    );
    await new Promise<void>((resolve, reject) => {
      runtime.docker.modem.followProgress(stream, (err: Error | null) =>
        err ? reject(err) : resolve(),
      );
    });
  };

  beforeAll(async () => {
    await requireDocker();
    runtime = await DockerRuntime.create({ transport: "socket" });
    try {
      await runtime.pullImage(BASE_IMAGE);
    } catch {
      return;
    }

    const org = await seedOrg();
    ctx = buildBackgroundContext(org);
    webPort = await freePort();
    apiPort = await freePort();
    project = (await seedProject(org.organizationId, {
      framework: "docker",
      hasBuild: false,
      hasServer: true,
      port: SVC_PORT,
      rollbackWindow: 3,
      runtimeMode: "docker",
      routeStrategy: "loopback-port",
    })) as never;

    // Two image-only services: the stack builds nothing, so a restore has no
    // source to fall back on — pins are the only way it can work.
    web = (await seedService(project.id, {
      name: "web",
      image: WEB_V2,
      ports: [`${webPort}:${SVC_PORT}`] as never,
    })) as never;
    api = (await seedService(project.id, {
      name: "api",
      image: API_V1,
      ports: [`${apiPort}:${SVC_PORT}`] as never,
    })) as never;

    contextDir = await mkdtemp(join(tmpdir(), "openship-compose-e2e-"));
    await buildImage(WEB_V1, "web-v1");
    await buildImage(WEB_V2, "web-v2");
    await buildImage(API_V1, "api-v1");

    const localPlatform = {
      platform: {
        target: "selfhosted" as const,
        runtime,
        routing: new NoopInfraProvider(),
        ssl: new NoopInfraProvider(),
        system: null,
        executor: createHostExecutor(),
      },
      effectiveTarget: "local" as const,
      runtimeMode: "docker" as const,
      usesManagedRouting: false,
      serverId: null,
      // Match the real local resolver: compose and single-container deploys
      // must contend in the same physical host-port namespace.
      hostPortTarget: LOCAL_HOST_PORT_TARGET,
    };
    vi.doMock("@repo/platform/engine/lib/deployment-runtime", async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        resolveDeploymentRuntime: async () => ({ runtime, serverId: null }),
        resolveDeploymentPlatform: async () => localPlatform,
        resolveServerExecutor: async () => ({
          id: "local",
          executor: createHostExecutor(),
          conn: { host: "127.0.0.1", port: 22, user: "root" },
          isLocal: true,
          ssh: null,
        }),
      };
    });
    // These factories close over this fixture's real runtime, after it exists.
    for (const module of ["@repo/platform/engine/lib/platform-config", "@repo/platform/engine/lib/resource-access"]) {
      vi.doMock(module, async (importOriginal) => {
        const actual = (await importOriginal()) as Record<string, unknown>;
        return { ...actual, platform: () => localPlatform.platform };
      });
    }
    vi.doMock("../../src/lib/controller-helpers", async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, platform: () => localPlatform.platform };
    });
    // This fixture deliberately has no edge daemon. Feed the allocation path
    // the strict scanner's authoritative empty result; all port claims,
    // reservations, Docker binds, and rollback lifecycle remain real.
    const edgeInventory = () => ({
      listLoopbackUpstreamPortsStrict: async () => new Set<number>(),
    });
    vi.doMock("@repo/adapters", async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        getPlatform: () => localPlatform.platform,
        edgeProxyFor: edgeInventory,
        loopbackPortInventoryFor: edgeInventory,
      };
    });
    vi.doMock("@repo/platform/engine/modules/deployments/service-checks", async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        emitInitialServiceChecks: async () => {},
        emitServiceCheckResults: async () => {},
        emitDeploymentCheck: async () => {},
        completeDeploymentCheck: async () => {},
      };
    });

    rollbackMod = await import("@repo/platform/engine/modules/deployments/rollback/index");
    ready = true;
  }, 300_000);

  afterAll(async () => {
    if (!project) return;
    for (const id of await runtime.listProjectContainerIds(project.id).catch(() => [])) {
      await runtime.destroy(id).catch(() => {});
    }
    for (const tag of [WEB_V1, WEB_V2, API_V1]) await runtime.removeImage(tag).catch(() => {});
    await runtime.removeNetwork(project.slug ?? project.id).catch(() => {});
    await runtime.dispose?.().catch(() => {});
    if (contextDir) await rm(contextDir, { recursive: true, force: true }).catch(() => {});
  }, 120_000);

  const composeSnapshot = (webImage: string) => ({
    framework: "docker",
    hasBuild: false,
    hasServer: true,
    port: SVC_PORT,
    deployTarget: "local" as const,
    runtimeMode: "docker" as const,
    serviceDeploymentMode: "services" as const,
    composeServices: [
      { id: web.id, name: "web", kind: "compose", image: webImage, environment: { ROLLBACK_SECRET: webImage === WEB_V1 ? "original-844" : "rotated-844" }, enabled: true, ports: [`${webPort}:${SVC_PORT}`] },
      { id: api.id, name: "api", kind: "compose", image: API_V1, environment: { API_SECRET: "api-secret-844" }, enabled: true, ports: [`${apiPort}:${SVC_PORT}`] },
    ],
  });

  it("pins BOTH services — including the one this release never rebuilt", async () => {
    expect(ready, "daemon unusable or base image unavailable").toBe(true);

    // ── v1: the release that built both services.
    const v1 = await seedDeployment(project, {
      commitSha: "1".repeat(40),
      imageRef: "compose", // the marker a compose release stores
      containerId: "compose",
      meta: composeSnapshot(WEB_V1) as never,
      version: 1,
      createdAt: new Date(Date.now() - 60 * 60_000) as never,
    });
    await seedServiceDeployment(v1.id, web, {
      imageRef: WEB_V1,
      createdAt: new Date(Date.now() - 59 * 60_000) as never,
    });
    await seedServiceDeployment(v1.id, api, {
      imageRef: API_V1,
      createdAt: new Date(Date.now() - 59 * 60_000) as never,
    });

    // ── v2: only `web` changed. `api` was skipped and recorded NO image —
    // exactly what a smart deploy leaves behind.
    const v2 = await seedDeployment(project, {
      commitSha: "2".repeat(40),
      imageRef: "compose",
      containerId: "compose",
      meta: composeSnapshot(WEB_V2) as never,
      version: 2,
      createdAt: new Date(Date.now() - 30 * 60_000) as never,
    });
    await seedServiceDeployment(v2.id, web, {
      imageRef: WEB_V2,
      createdAt: new Date(Date.now() - 29 * 60_000) as never,
    });
    await seedServiceDeployment(v2.id, api, {
      status: "skipped",
      reason: "unchanged",
      createdAt: new Date(Date.now() - 29 * 60_000) as never,
    });
    // Deliberately no active pointer yet: a release can't be "restored" onto
    // itself, so leaving the project without one lets both plans be inspected.
    // The next test establishes a live stack by deploying v2 for real.

    // The plan for v2: web from its own row, api resolved BACKWARDS to v1's row.
    const { plan } = await rollbackMod.resolveRestorePlan(v2.id);
    expect(plan).toMatchObject({
      mode: "redeploy-pinned",
      handoverImages: { web: WEB_V2, api: API_V1 },
      rebuildServices: [],
    });
    expect(rollbackMod.planNeedsRepository(plan)).toBe(false);

    // And for v1: web rolls back to WEB_V1, api stays on the image it never left.
    const v1Plan = (await rollbackMod.resolveRestorePlan(v1.id)).plan;
    expect(v1Plan).toMatchObject({
      mode: "redeploy-pinned",
      handoverImages: { web: WEB_V1, api: API_V1 },
      rebuildServices: [],
    });
  }, 120_000);

  it("rollback() brings the whole stack back to v1 without building anything", async () => {
    expect(ready).toBe(true);
    const { rows: before } = await repos.deployment.listByProject(project.id, { perPage: 50 });
    const v1 = before.find((r) => r.commitSha === "1".repeat(40))!;
    const known = new Set(before.map((r) => r.id));
    const imagesBefore = (await runtime.listProjectImages(project.id)).length;

    // Bring v2 up for real first, so the restore has a live stack to replace.
    await rollbackMod.rollback(ctx, v2Id(before));
    const forward = await waitForFresh(project.id, known);
    expect(forward.status, forward.errorMessage ?? "").toBe("ready");
    expect(await get(`http://127.0.0.1:${webPort}/version.txt`)).toBe("web-v2");
    expect(await get(`http://127.0.0.1:${apiPort}/version.txt`)).toBe("api-v1");

    // ── Now the actual rollback to v1.
    const known2 = new Set(
      (await repos.deployment.listByProject(project.id, { perPage: 50 })).rows.map((r) => r.id),
    );
    await rollbackMod.rollback(ctx, v1.id);
    const restore = await waitForFresh(project.id, known2);
    expect(restore.status, restore.errorMessage ?? "").toBe("ready");

    // web is back on v1; api — which nothing asked to change — still serves.
    expect(await get(`http://127.0.0.1:${webPort}/version.txt`)).toBe("web-v1");
    expect(await get(`http://127.0.0.1:${apiPort}/version.txt`)).toBe("api-v1");

    // NOTHING was built: the project's image set is unchanged.
    expect((await runtime.listProjectImages(project.id)).length).toBe(imagesBefore);

    // The restore's own per-service rows record what it actually ran.
    const rows = await repos.service.listByDeployment(restore.id);
    const byName = new Map(rows.map((r) => [r.serviceName, r.imageRef]));
    // Names included: a restore OF THIS restore keys its pins by service name, so
    // a null name here would silently rebuild the whole stack next time.
    expect(byName.get("web")).toBe(WEB_V1);
    expect(byName.get("api")).toBe(API_V1);
    const webRow = rows.find(row => row.serviceName === "web")!;
    const live = await runtime.docker.getContainer(webRow.containerId!).inspect();
    expect(live.Config.Env).toContain("ROLLBACK_SECRET=original-844");
    const stored = await db.query.deployment.findFirst({ where: eq(schema.deployment.id, restore.id) });
    expect((stored!.meta as Record<string, unknown>).composeServices).toEqual(expect.stringMatching(/^openship:config:v1:/));
    expect(JSON.stringify(stored!.meta)).not.toContain("original-844");
  }, 600_000);

  it("cancels a lost pre-activation host callback, preserves v1, and lets the next real rollout finish", async () => {
    expect(ready).toBe(true);
    const activeProject = (await repos.project.findById(project.id))!;
    const beforeIds = new Set(await runtime.listProjectContainerIds(project.id));
    expect(await get(`http://127.0.0.1:${webPort}/version.txt`)).toBe("web-v1");
    expect(await get(`http://127.0.0.1:${apiPort}/version.txt`)).toBe("api-v1");

    const baseExecutor = createHostExecutor();
    let scopedSignal: AbortSignal | undefined;
    let channelClosed = false;
    const lostRead = vi.fn(() => {
      const signal = scopedSignal;
      if (!signal) throw new Error("preflight escaped the deployment executor scope");
      return new Promise<string>((_resolve, reject) => {
        const cancel = () => {
          // The real ssh2 implementation closes SFTP first; this seam makes the
          // Docker-level assertion depend on the same ordering contract.
          channelClosed = true;
          const error = new Error("lost SFTP callback cancelled after close");
          error.name = "AbortError";
          reject(error);
        };
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
    });
    const executor = new Proxy(baseExecutor, {
      get(target, prop, receiver) {
        if (prop === "runWithAbortSignal") {
          return async <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => {
            scopedSignal = signal;
            try {
              return await fn();
            } finally {
              if (scopedSignal === signal) scopedSignal = undefined;
            }
          };
        }
        if (prop === "readFile") return lostRead;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as CommandExecutor;
    let injectLostCallback = true;
    const system = {
      ensureFeature: vi.fn(async () => {
        if (!injectLostCallback) return;
        injectLostCallback = false;
        await executor.readFile("/var/lib/openship/setup-state.json");
      }),
    };
    const logger = new BuildLogger(() => {});
    const cancelledDep = await seedDeployment(activeProject, {
      // This test invokes the deploy phase directly; keep the fixture terminal
      // so it does not contend with the orchestrator's one-in-flight DB guard.
      status: "ready",
      imageRef: "compose",
      containerId: "compose",
      meta: composeSnapshot(WEB_V2) as never,
    });
    const controller = new AbortController();
    const { deployComposeServices } = await import(
      "@repo/platform/engine/modules/deployments/compose/deploy.service"
    );
    let activationStarted = false;
    const cancelled = deployComposeServices(
      activeProject,
      cancelledDep,
      runtime,
      logger,
      {
        builtImages: new Map([
          [web.id, WEB_V2],
          [api.id, API_V1],
        ]),
        preparedLocalImages: new Map([
          [web.id, WEB_V2],
          [api.id, API_V1],
        ]),
        routing: new NoopInfraProvider(),
        ssl: new NoopInfraProvider(),
        system: system as never,
        executor,
        localHost: true,
        hostPortTarget: LOCAL_HOST_PORT_TARGET,
        signal: controller.signal,
        onArtifactActivationStart: () => {
          activationStarted = true;
        },
      },
    );
    await vi.waitFor(() => expect(lostRead).toHaveBeenCalledTimes(1));
    const cancellation = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await cancellation;

    expect(channelClosed).toBe(true);
    expect(activationStarted).toBe(false);
    expect(new Set(await runtime.listProjectContainerIds(project.id))).toEqual(beforeIds);
    expect(await get(`http://127.0.0.1:${webPort}/version.txt`)).toBe("web-v1");
    expect(await get(`http://127.0.0.1:${apiPort}/version.txt`)).toBe("api-v1");

    const nextDep = await seedDeployment(activeProject, {
      status: "deploying",
      imageRef: "compose",
      containerId: "compose",
      meta: composeSnapshot(WEB_V2) as never,
    });
    const nextResult = await deployComposeServices(activeProject, nextDep, runtime, logger, {
      builtImages: new Map([
        [web.id, WEB_V2],
        [api.id, API_V1],
      ]),
      preparedLocalImages: new Map([
        [web.id, WEB_V2],
        [api.id, API_V1],
      ]),
      routing: new NoopInfraProvider(),
      ssl: new NoopInfraProvider(),
      system: system as never,
      executor,
      localHost: true,
      hostPortTarget: LOCAL_HOST_PORT_TARGET,
      signal: new AbortController().signal,
    });

    expect(nextResult.status).toBe("ready");
    await repos.deployment.updateStatus(nextDep.id, "ready");
    expect(await get(`http://127.0.0.1:${webPort}/version.txt`)).toBe("web-v2");
    expect(await get(`http://127.0.0.1:${apiPort}/version.txt`)).toBe("api-v1");
  }, 600_000);

  /** v2's id, from a listing (newest-first). */
  function v2Id(rows: Array<{ id: string; commitSha: string | null }>): string {
    return rows.find((r) => r.commitSha === "2".repeat(40))!.id;
  }

  async function waitForFresh(
    projectId: string,
    knownIds: Set<string>,
    timeoutMs = 300_000,
  ): Promise<{ id: string; status: string; errorMessage: string | null }> {
    const deadline = Date.now() + timeoutMs;
    let last = "";
    while (Date.now() < deadline) {
      const { rows } = await repos.deployment.listByProject(projectId, { perPage: 50 });
      const fresh = rows.find((r) => !knownIds.has(r.id));
      if (fresh) {
        last = fresh.status;
        if (["ready", "partial_failure", "failed", "cancelled"].includes(fresh.status)) {
          if (fresh.status !== "ready") {
            const session = await repos.deployment.findBuildSessionByDeploymentId(fresh.id);
            const logs = (session?.logs as Array<{ message: string }> | null) ?? [];
            console.error(
              `[compose restore ${fresh.id}] ${fresh.errorMessage ?? "no error"}\n` +
                logs.slice(-40).map((l) => l.message).join(""),
            );
          }
          if (fresh.status === "ready") {
            let quiescent = false;
            while (Date.now() < deadline) {
              const inFlight = await repos.deployment.listInFlightByProject(projectId);
              if (!inFlight.some((row) => row.id === fresh.id)) {
                quiescent = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 100));
            }
            if (!quiescent) throw new Error(`deploy ${fresh.id} became ready but never quiesced`);
          }
          return fresh as never;
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`deploy never finished (last status: ${last || "no new row"})`);
  }
});
