import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { BuildLogger, DockerRuntime, projectVolumeName, type ResourceConfig } from "@repo/adapters";
import { createShip } from "@repo/sdk/native";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { repos, type Project } from "@repo/db";
import { resolveRuntimeResources } from "@repo/platform/engine/lib/resources";
import { routeProjectChanges } from "@repo/platform/engine/modules/deployments/service-changes";
import { projectServicesToDeployableServices } from "@repo/platform/engine/modules/deployments/compose/project-services";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";
import { seedDeployment, seedOrg, seedProject, setActive } from "../helpers/seed";

const IMAGE = "postgres:16-alpine";
const DATABASE_COMMAND = "psql -h db -U app -d app -At -v ON_ERROR_STOP=1";

describeDockerE2E("unchanged Compose database deployments (#986)", () => {
  let runtime: DockerRuntime;
  const projects: Project[] = [];

  beforeAll(async () => {
    await requireDocker();
    runtime = await DockerRuntime.create({ transport: "socket" });
    await runtime.pullImage(IMAGE);
  }, 120_000);

  afterEach(async ({ task }) => {
    vi.restoreAllMocks();
    for (const project of projects.splice(0)) {
      for (const id of await runtime.listProjectContainerIds(project.id)) {
        if (task.result?.state === "fail") {
          console.error(
            `Container ${id}:\n${(await runtime.getRuntimeLogs(id, 60)).map((entry) => entry.message).join("\n")}`,
          );
        }
        await runtime.destroy(id);
      }
      await runtime.removeNetwork(project.slug);
      await runtime.removeVolume(projectVolumeName(project.id, project.slug, "pgdata"));
      await runtime.removeVolume(projectVolumeName(project.id, project.slug, "appdata"));
    }
  });

  afterAll(async () => {
    await runtime?.dispose();
  });

  async function stack() {
    const { userId, organizationId } = await seedOrg();
    const project = await seedProject(organizationId, {
      slug: `compose-986-${crypto.randomUUID().slice(0, 8)}`,
      framework: "docker-compose",
      routeStrategy: "container-ip",
      runtimeMode: "docker",
    });
    projects.push(project);
    const parsed: Parameters<typeof repos.service.syncFromCompose>[1] = [
      {
        name: "db",
        image: IMAGE,
        environment: { POSTGRES_USER: "app", POSTGRES_DB: "app", POSTGRES_PASSWORD: "test-only" },
        volumes: ["pgdata:/var/lib/postgresql/data"],
        advanced: {
          healthcheck: { test: ["CMD", "pg_isready", "-U", "app"], interval: "1s", retries: 30 },
        },
        // Deliberately no stop_grace_period, matching the issue's PostgreSQL service.
      },
      {
        name: "app",
        image: IMAGE,
        build: ".",
        dependsOn: ["db"],
        environment: { PGPASSWORD: "test-only" },
        volumes: ["appdata:/var/lib/postgresql/data"],
        commandArgv: ["sh", "-c", "trap 'exit 0' TERM INT; while :; do sleep 1 & wait $!; done"],
      },
    ];

    async function deploy(appName = "app", source: "import" | "redeploy" = "import", files?: string[]) {
      // Exercise the real shared writes used by ensure, requestBuildAccess,
      // and the worker's frozen snapshot, including the sync AFTER dep creation.
      if (source === "redeploy") {
        await repos.service.reconcileFromCompose(project.id, parsed);
      } else {
        await repos.service.syncFromCompose(project.id, parsed, { composeAuthoritative: true });
      }
      const services = await repos.service.listByProject(project.id);
      const snapshot = projectServicesToDeployableServices(services);
      await repos.service.syncFromCompose(project.id, snapshot, { removeMissing: false });
      const current = (await repos.project.findById(project.id))!;
      const resources = current.resources as ResourceConfig | null;
      const deployment = await seedDeployment(project, {
        status: "deploying",
        imageRef: "compose",
        containerId: "compose",
        meta: {
          runtimeMode: "docker",
          deployTarget: "local",
          composeServices: snapshot,
          resources,
        },
      });
      await repos.service.syncFromCompose(project.id, snapshot, { removeMissing: false });
      const { deployComposeServices } =
        await import("@repo/platform/engine/modules/deployments/compose/deploy.service");
      const route = files && await routeProjectChanges(current, services, { file: vi.fn() }, "base", "head", files);
      const targetServiceIds = route?.mode === "services" ? new Set(route.serviceIds) : undefined;
      const result = await deployComposeServices(
        current,
        deployment,
        runtime,
        new BuildLogger(() => undefined),
        {
          executor: null,
          localHost: false,
          resources: resolveRuntimeResources(resources, { isCloud: false }),
          // The buildable app is rebuilt each time; use the prepared test image
          // so this regression exercises activation without unrelated build tools.
          targetServiceIds,
          keepUnchanged: !!targetServiceIds,
          builtImages: new Map(services.filter((s) => s.build && (!targetServiceIds || targetServiceIds.has(s.id))).map((s) => [s.id, IMAGE])),
          preparedLocalImages: new Map(services.map((s) => [s.id, IMAGE])),
        },
      );
      expect(result.status, JSON.stringify(result)).toBe("ready");
      await repos.deployment.updateStatus(deployment.id, "ready");
      await setActive(project.id, deployment.id);
      const rows = await repos.service.listByDeployment(deployment.id);
      expect(rows).toHaveLength(parsed.length);
      const db = rows.find((row) => row.serviceName === "db")!;
      const app = rows.find((row) => row.serviceName === appName)!;
      expect(db.containerId).toBeTruthy();
      expect(app.containerId).toBeTruthy();
      const exec = await runtime.inContainerExecutor(app.containerId!);
      await expect
        .poll(
          async () => {
            try {
              return (await exec.exec(`${DATABASE_COMMAND} -c 'SELECT 1'`)).trim();
            } catch {
              return "not ready";
            }
          },
          { interval: 200, timeout: 30_000 },
        )
        .toBe("1");
      return { result, db, app, exec, rows, targetServiceIds };
    }

    return { project, userId, parsed, deploy };
  }

  it("saves the Compose worker through the native SDK, then redeploys while the database stays live", async () => {
    const { project, userId, deploy } = await stack();
    const first = await deploy();
    await first.exec.exec(`${DATABASE_COMMAND} -c "CREATE TABLE marker(value text); INSERT INTO marker VALUES ('persists')"`);
    const user = (await repos.user.findById(userId))!;
    const ship = createShip({ platform: getPlatformKernel(), identity: {
      resolve: async () => ({ user: { id: user.id, email: user.email, name: user.name }, sessionId: "settings-local" }),
    } });
    const { services } = await ship.scope({ identity: "verified", organizationId: project.organizationId });
    const worker = await services.get(project.id, first.app.serviceId);
    await services.sync(project.id, {
      changed: [{
        name: worker.name,
        image: worker.image!,
        build: worker.build!,
        environment: { ...worker.environment, VERIFY_SETTINGS: "configured" },
        volumes: worker.volumes!,
        dependsOn: worker.dependsOn!,
        command: worker.command ?? undefined,
      }],
      removed: [],
      expected: { [worker.id]: worker.updatedAt },
    });
    expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(first.app.deploymentId);
    expect(await runtime.listProjectContainerIds(project.id)).toContain(first.app.containerId);
    const next = await deploy("app", "redeploy");
    expect(next.app.containerId).not.toBe(first.app.containerId);
    expect(next.db.containerId).toBe(first.db.containerId);
    expect((await next.exec.exec("printenv VERIFY_SETTINGS")).trim()).toBe("configured");
    expect((await next.exec.exec(`${DATABASE_COMMAND} -c "SELECT value FROM marker"`)).trim()).toBe("persists");
  });

  it("updates only the changed app while its sibling and PostgreSQL stay live (#2115)", async () => {
    const { parsed, deploy } = await stack();
    parsed[1]!.build = "./app";
    parsed.push({ ...parsed[1]!, name: "worker", build: "./worker", volumes: [] });
    const first = await deploy();
    const worker = first.rows.find((row) => row.serviceName === "worker")!;
    expect(worker.containerId).toBeTruthy();
    const startedAt = await first.exec.exec('psql -h db -U app -d app -At -c "SELECT pg_postmaster_start_time()"');
    const activate = vi.spyOn(runtime, "deployServiceWorkload");
    const next = await deploy("app", "redeploy", ["app/index.ts"]);
    expect(next.targetServiceIds).toEqual(new Set([first.app.serviceId, first.db.serviceId]));
    expect(activate.mock.calls.map(([, config]) => config.serviceName)).toEqual(["app"]);
    expect(next.app.containerId).not.toBe(first.app.containerId);
    expect(next.rows.find((row) => row.serviceName === "worker")?.containerId).toBe(worker.containerId);
    expect(next.db.containerId).toBe(first.db.containerId);
    expect(await next.exec.exec('psql -h db -U app -d app -At -c "SELECT pg_postmaster_start_time()"')).toBe(startedAt);
  }, 120_000);

  it("keeps PostgreSQL running while repeatedly replacing only the buildable app", async () => {
    const fixture = await stack();
    const first = await fixture.deploy();
    await first.exec.exec(
      `${DATABASE_COMMAND} -c "CREATE TABLE marker (value text); INSERT INTO marker VALUES ('survives')"`,
    );
    const startedAt = (
      await first.exec.exec(`${DATABASE_COMMAND} -c 'SELECT pg_postmaster_start_time()'`)
    ).trim();
    const activate = vi.spyOn(runtime, "deployServiceWorkload");
    const destroy = vi.spyOn(runtime, "destroy");
    let previousAppId = first.app.containerId;

    for (let attempt = 0; attempt < 3; attempt++) {
      activate.mockClear();
      destroy.mockClear();
      const next = await fixture.deploy();
      expect(next.db.containerId).toBe(first.db.containerId);
      expect(next.app.containerId).not.toBe(previousAppId);
      expect(next.result.summary.deployed).toBe(1);
      expect(activate.mock.calls.map(([, config]) => config.serviceName)).toEqual(["app"]);
      expect(destroy).not.toHaveBeenCalledWith(first.db.containerId);
      expect(
        (await next.exec.exec(`${DATABASE_COMMAND} -c 'SELECT pg_postmaster_start_time()'`)).trim(),
      ).toBe(startedAt);
      expect(
        (await next.exec.exec(`${DATABASE_COMMAND} -c 'SELECT value FROM marker'`)).trim(),
      ).toBe("survives");
      expect(await runtime.listProjectContainerIds(fixture.project.id)).toHaveLength(2);
      expect(await repos.service.listByProject(fixture.project.id)).toHaveLength(2);
      previousAppId = next.app.containerId;
    }
  });

  it("reaps a removed service after cutover and restores its saved data on reintroduction", async () => {
    const fixture = await stack();
    const first = await fixture.deploy();
    await first.exec.exec("printf survives > /var/lib/postgresql/data/compose-review-marker");
    const original = structuredClone(fixture.parsed[1]!);
    fixture.parsed[1] = { ...original, name: "worker", volumes: [] };
    const next = await fixture.deploy("worker");
    expect(next.db.containerId).toBe(first.db.containerId);
    expect(await runtime.listProjectContainerIds(fixture.project.id)).not.toContain(first.app.containerId);
    expect((await repos.service.listByProject(fixture.project.id)).map(service => service.name).sort()).toEqual(["db", "worker"]);
    expect(await repos.service.findById(first.app.serviceId)).toMatchObject({ archivedAt: expect.any(Date) });
    expect(await repos.service.listByDeployment(first.app.deploymentId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ serviceId: first.app.serviceId, containerId: first.app.containerId }),
    ]));
    expect((await runtime.listAllVolumes()).map(volume => volume.name)).toContain(projectVolumeName(fixture.project.id, fixture.project.slug, "appdata"));
    fixture.parsed[1] = original;
    const restored = await fixture.deploy();
    expect(restored.app.serviceId).toBe(first.app.serviceId);
    expect((await restored.exec.exec("cat /var/lib/postgresql/data/compose-review-marker")).trim()).toBe("survives");
    expect(await runtime.listProjectContainerIds(fixture.project.id)).toHaveLength(2);
  });

  it("applies a real database configuration change with a clean shutdown and retained data", async () => {
    const fixture = await stack();
    const first = await fixture.deploy();
    await first.exec.exec(
      `${DATABASE_COMMAND} -c "CREATE TABLE marker (value text); INSERT INTO marker VALUES ('survives')"`,
    );
    fixture.parsed[0]!.environment = { ...fixture.parsed[0]!.environment, PGAPPNAME: "updated" };
    const next = await fixture.deploy();

    expect(next.db.containerId).not.toBe(first.db.containerId);
    const dbExec = await runtime.inContainerExecutor(next.db.containerId!);
    for (let probe = 0; probe < 3; probe++) {
      // A terminated exec watchdog must be reaped by its wrapper, not adopted
      // by PostgreSQL as PID 1 and mistaken for a crashed database process.
      expect((await dbExec.exec("printenv PGAPPNAME")).trim()).toBe("updated");
      expect(
        (await next.exec.exec(`${DATABASE_COMMAND} -c 'SELECT value FROM marker'`)).trim(),
      ).toBe("survives");
    }
    // PostgreSQL records the previous stop in its control file, so this checks
    // the actual shutdown behavior rather than whether stop() was called.
    const logs = await runtime.getRuntimeLogs(next.db.containerId!, 100);
    expect(logs.map((entry) => entry.message).join("\n")).not.toMatch(
      /was not properly shut down|automatic recovery in progress|database system was interrupted/,
    );

    const repeated = await fixture.deploy();
    expect(repeated.db.containerId).toBe(next.db.containerId);
    expect(await runtime.listProjectContainerIds(fixture.project.id)).toHaveLength(2);
  });

  it.each([
    {
      behavior: "applies changed project resource limits to an otherwise unchanged database",
      own: undefined,
      recreate: true,
      expected: { cpuCores: 1, memoryMb: 256 },
    },
    {
      behavior: "keeps the database when service overrides leave its effective limits unchanged",
      own: { cpuCores: 2, memoryMb: 512 },
      recreate: false,
      expected: { cpuCores: 2, memoryMb: 512 },
    },
    {
      behavior: "applies an inherited CPU change while preserving the service's memory override",
      own: { memoryMb: 512 },
      recreate: true,
      expected: { cpuCores: 1, memoryMb: 512 },
    },
  ])("$behavior", async ({ own, recreate, expected }) => {
    const fixture = await stack();
    if (own) {
      fixture.parsed[0]!.advanced = { ...fixture.parsed[0]!.advanced, resources: own };
    }
    const first = await fixture.deploy();
    await repos.project.update(fixture.project.id, {
      resources: { cpuCores: 1, memoryMb: 256, diskMb: 0 },
    });
    const next = await fixture.deploy();
    expect(next.db.containerId === first.db.containerId).toBe(!recreate);
    expect(await runtime.getContainerInfo(next.db.containerId!)).toMatchObject({
      resources: expected,
    });

    const repeated = await fixture.deploy();
    expect(repeated.db.containerId).toBe(next.db.containerId);
    expect(await runtime.listProjectContainerIds(fixture.project.id)).toHaveLength(2);
  });

  it("recreates an unchanged database when its previous container is stopped", async () => {
    const fixture = await stack();
    const first = await fixture.deploy();
    await runtime.stop(first.db.containerId!);
    const next = await fixture.deploy();
    expect(next.db.containerId).not.toBe(first.db.containerId);
    expect(await runtime.getContainerInfo(next.db.containerId!)).toMatchObject({
      status: "running",
    });
    expect(next.result.summary.deployed).toBe(2);
    expect(await runtime.listProjectContainerIds(fixture.project.id)).toHaveLength(2);
  });
});
