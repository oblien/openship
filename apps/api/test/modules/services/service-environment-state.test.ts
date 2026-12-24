import { repos, seedOwner, installFakeRunner } from "../jobs/_harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { ENV_MASK } from "@repo/core";
import { loadServiceDeployEnvironment } from "@repo/platform/engine/modules/deployments/compose/required-env-preflight";
import { BuildLogger, DockerRuntime } from "@repo/adapters";
import { OpenshipClient } from "@repo/sdk/client";
import { decrypt, encrypt } from "@repo/platform/engine/lib/encryption";
import * as deploymentRuntime from "@repo/platform/engine/lib/deployment-runtime";
import * as edgeTarget from "@repo/platform/engine/lib/edge-target";
import * as serverTarget from "@repo/platform/engine/lib/server-target";
import { assertSyncedServiceEnvironment } from "@repo/platform/engine/modules/services/service-environment-state";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { parseComposeFile } from "@repo/platform/engine/lib/compose-parser";
import { serviceRoutes } from "../../../src/modules/services/service.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import {
  seedDeployment,
  seedProject,
  seedService,
  seedServiceDeployment,
  setActive,
} from "../../helpers/seed";

installFakeRunner();
const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/projects/:id/services", serviceRoutes);

describe("effective service environment through HTTP, SDK and real storage", () => {
  let owner: Awaited<ReturnType<typeof seedOwner>>;
  let client: OpenshipClient;
  let project: Awaited<ReturnType<typeof seedProject>>;
  let service: Awaited<ReturnType<typeof seedService>>;
  beforeEach(async () => {
    owner = await seedOwner();
    project = await seedProject(owner.orgId, {
      framework: "docker-compose",
      runtimeMode: "docker",
    });
    service = await seedService(project.id, {
      name: "api",
      environment: {
        INLINE: "compose-default",
        DATABASE_URL: "postgres://${DB_PASSWORD}@db/app",
        SHARED: "compose-wins",
      },
      advanced: { environmentTemplateKeys: ["DATABASE_URL"] },
    });
    const deployment = await seedDeployment(project);
    await setActive(project.id, deployment.id);
    await repos.project.bulkSetEnvVars(
      project.id,
      "production",
      [
        { key: "DB_PASSWORD", value: encrypt("project-secret"), isSecret: true },
        { key: "SHARED", value: encrypt("project-default") },
        { key: "PROJECT_ONLY", value: encrypt("shared") },
      ],
      null,
    );
    client = new OpenshipClient({
      baseUrl: "http://openship.test",
      token: owner.token,
      organizationId: owner.orgId,
      fetch: ((url, init) => app.request(url as string, init)) as typeof fetch,
    });
    vi.spyOn(deploymentRuntime, "resolveDeploymentRuntimeForRead").mockRejectedValue(
      new Error("Cannot reach the deployment server over SSH"),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("filters shared variables before resolving Compose expressions for build, deployment, and runtime settings", async () => {
    const env = { DB_PASSWORD: "db-at-runtime", COMPILE: "build-marker", SHARED_FLAG: "both-phases" };
    const envPhases = { DB_PASSWORD: "runtime", COMPILE: "build" } as const;
    await repos.project.bulkSetEnvVars(project.id, "production", [
      { key: "COMPILE", value: encrypt(env.COMPILE), phase: "build" },
      { key: "DB_PASSWORD", value: encrypt(env.DB_PASSWORD), phase: "runtime" },
      { key: "SHARED_FLAG", value: encrypt(env.SHARED_FLAG) },
    ]);
    const dep = await seedDeployment(project, { meta: { envPhases } });
    const layers = { projectId: project.id, service, dep, projectEnv: env, frozenEnv: env, logger: new BuildLogger() };
    const build = await loadServiceDeployEnvironment({ ...layers, phase: "build" });
    const runtime = await loadServiceDeployEnvironment(layers);
    expect(build.env).toMatchObject({ COMPILE: env.COMPILE, SHARED_FLAG: env.SHARED_FLAG });
    expect(build.env).not.toHaveProperty("DB_PASSWORD");
    expect(build.env.DATABASE_URL).not.toContain(env.DB_PASSWORD);
    expect(runtime.env).toMatchObject({ DATABASE_URL: "postgres://db-at-runtime@db/app", SHARED_FLAG: env.SHARED_FLAG });
    expect(runtime.env).not.toHaveProperty("COMPILE");
    const saved = await client.services.getEnvironment(project.id, service.id);
    expect(saved.variables.map(row => row.key)).toContain("DB_PASSWORD");
    expect(saved.variables.map(row => row.key)).not.toContain("COMPILE");
  });

  it("captures a synced service override without image defaults and rejects missing or unsaved live values", async () => {
    await repos.project.bulkSetEnvVars(project.id, "production", [
      { key: "SHARED", value: encrypt("service-wins") },
    ], service.id);
    const active = (await repos.project.findById(project.id))!.activeDeploymentId!;
    await seedServiceDeployment(active, service, { containerId: "current-api" });
    const runtime = await DockerRuntime.create({ dockerSocketPath: "/tmp/openship-test-absent.sock" });
    vi.spyOn(runtime, "supports").mockReturnValue(false);
    vi.spyOn(runtime, "dispose").mockResolvedValue(undefined);
    const env = {
      INLINE: "compose-default", DATABASE_URL: "postgres://project-secret@db/app",
      DB_PASSWORD: "project-secret", SHARED: "service-wins", PROJECT_ONLY: "shared",
    };
    const detail = {
      id: "current-api", name: "api", image: "node:22", imageId: "sha256:node-image", state: "running" as const,
      env: [...Object.entries(env).map(([key, value]) => `${key}=${value}`), "NODE_VERSION=22.0.0"],
      labels: { "openship.project": project.id, "openship.service": service.name },
      networks: [], mounts: [], ports: [],
    };
    const inspect = vi.spyOn(runtime, "inspectContainer").mockResolvedValue(detail);
    vi.spyOn(runtime, "inspectImageEnv").mockResolvedValue(["NODE_VERSION=22.0.0"]);
    vi.mocked(deploymentRuntime.resolveDeploymentRuntimeForRead).mockResolvedValue({ runtime, serverId: null, hostPortTarget: null });
    const ctx = buildBackgroundContext({ userId: owner.userId, organizationId: owner.orgId });
    expect(await assertSyncedServiceEnvironment(ctx, project.id, service.id)).toEqual(env);
    inspect.mockResolvedValue({ ...detail, env: [...detail.env, "UNSAVED=keep-me"] });
    await expect(assertSyncedServiceEnvironment(ctx, project.id, service.id)).rejects.toThrow(/saved and running environments differ/);
    inspect.mockResolvedValue({ ...detail, env: detail.env.filter((item) => !item.startsWith("SHARED=")) });
    await expect(assertSyncedServiceEnvironment(ctx, project.id, service.id)).rejects.toThrow(/saved and running environments differ/);
    inspect.mockRejectedValue(new Error("Docker unavailable"));
    await expect(assertSyncedServiceEnvironment(ctx, project.id, service.id)).rejects.toThrow(/Docker unavailable/);
  });

  it("shows Compose and shared variables with zero overrides, without contacting Docker or leaking secrets", async () => {
    const state = await client.services.getEnvironment(project.id, service.id);
    expect(state.status).toBe("unchecked");
    expect(state.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "INLINE", value: ENV_MASK, source: "compose" }),
        expect.objectContaining({ key: "DATABASE_URL", value: ENV_MASK, source: "compose" }),
        expect.objectContaining({ key: "PROJECT_ONLY", value: "shared", source: "project" }),
      ]),
    );
    expect(JSON.stringify(state)).not.toContain("project-secret");
    expect(deploymentRuntime.resolveDeploymentRuntimeForRead).not.toHaveBeenCalled();
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
    expect(
      await client.services.revealEnv(project.id, service.id, {
        keys: ["DATABASE_URL"],
        source: "effective",
        environment: "production",
      }),
    ).toEqual({ DATABASE_URL: "postgres://project-secret@db/app" });
  });

  it("keeps saved variables visible when the remote daemon is unavailable", async () => {
    const saved = await client.services.getEnvironment(project.id, service.id);
    const state = await client.services.getEnvironment(project.id, service.id, {
      inspectRuntime: true,
    });
    expect(state.variables).toEqual(saved.variables);
    expect(state).toMatchObject({
      status: "unavailable",
      changedKeys: [],
      message: "Cannot reach the deployment server over SSH",
    });
  });

  it.each(["docker", "cloud"])(
    "resolves port-only public URLs on the %s deployment target",
    async (target) => {
      const managed = target === "cloud"
        ? await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Managed server" })
        : null;
      const server = managed ? await repos.server.findByWorkspace(managed.id, owner.orgId) : null;
      const stack = await seedProject(owner.orgId, {
        serverId: server?.id,
        framework: "docker-compose",
        runtimeMode: "docker",
      });
      const api = await seedService(stack.id, {
        name: "api",
        environment: { BACKEND_ORIGIN: "{{publicUrl:backend:8080}}" },
      });
      await seedService(stack.id, { name: "backend", exposed: false, ports: ["8080:8080"] });
      const deployment = await seedDeployment(stack, {
        meta: server ? { deployTarget: "cloud", serverId: server.id, managedWorkspaceId: managed!.id,
          managedServer: { projectId: stack.id, workspaceId: "provider-vm", ownerWorkspaceId: managed!.id } } : {},
      });
      await setActive(stack.id, deployment.id);
      await seedServiceDeployment(deployment.id, api, { containerId: "current-api" });
      const runtime = await DockerRuntime.create({
        dockerSocketPath: "/tmp/openship-test-absent.sock",
      });
      vi.spyOn(runtime, "supports").mockReturnValue(false);
      vi.spyOn(runtime, "dispose").mockResolvedValue(undefined);
      vi.spyOn(runtime, "inspectContainer").mockResolvedValue({
        id: "current-api",
        name: "api",
        image: "test-image",
        imageId: "sha256:test-image",
        state: "running",
        env: ["BACKEND_ORIGIN=http://203.0.113.5:8080"],
        labels: { "openship.project": stack.id, "openship.service": "api" },
        networks: [],
        mounts: [],
        ports: [],
      });
      vi.spyOn(runtime, "inspectImageEnv").mockResolvedValue([]);
      vi.mocked(deploymentRuntime.resolveDeploymentRuntimeForRead).mockResolvedValue({
        runtime,
        serverId: server?.id ?? null,
        hostPortTarget: null,
      });
      vi.spyOn(serverTarget, "resolveServerHost").mockResolvedValue(null);
      const edge = vi
        .spyOn(edgeTarget, "resolveEdgeTargetHost")
        .mockResolvedValue({ host: "203.0.113.5" });

      const state = await client.services.getEnvironment(stack.id, api.id, {
        inspectRuntime: true,
      });
      expect(state.variables).toEqual([
        expect.objectContaining({ key: "BACKEND_ORIGIN", value: ENV_MASK, source: "compose" }),
      ]);
      if (target === "cloud") {
        // The control server's reachable port is not a Cloud workspace's public URL.
        expect(state).toMatchObject({
          status: "unavailable",
          message: "Public URLs are missing for environment variables: BACKEND_ORIGIN",
        });
        expect(edge).not.toHaveBeenCalled();
      } else {
        expect(state).toMatchObject({ status: "synced", changedKeys: [] });
      }
    },
  );

  it("does not offer unchanged image defaults for recovery, even if explicitly repeated by a legacy container", async () => {
    const deployment = (await repos.deployment.findById(
      (await repos.project.findById(project.id))!.activeDeploymentId!,
    ))!;
    await seedServiceDeployment(deployment.id, service, { containerId: "legacy-api" });
    const runtime = await DockerRuntime.create({
      dockerSocketPath: "/tmp/openship-test-absent.sock",
    });
    vi.spyOn(runtime, "supports").mockReturnValue(false);
    vi.spyOn(runtime, "dispose").mockResolvedValue(undefined);
    vi.spyOn(runtime, "inspectContainer").mockResolvedValue({
      id: "legacy-api",
      name: "api",
      image: "node:22",
      imageId: "sha256:node-image",
      state: "running",
      // Docker appends non-overridden image defaults; these equal defaults were
      // explicitly included by an older deployment and precede that suffix.
      env: ["NODE_VERSION=22.0.0", "YARN_VERSION=1.22.22", "RECOVER_ME=keep-me", "PATH=/usr/bin"],
      labels: { "openship.project": project.id, "openship.service": service.name },
      networks: [],
      mounts: [],
      ports: [],
    });
    vi.spyOn(runtime, "inspectImageEnv").mockResolvedValue([
      "PATH=/usr/bin",
      "NODE_VERSION=22.0.0",
      "YARN_VERSION=1.22.22",
    ]);
    vi.mocked(deploymentRuntime.resolveDeploymentRuntimeForRead).mockResolvedValue({
      runtime,
      serverId: null,
      hostPortTarget: null,
    });
    const state = await client.services.getEnvironment(project.id, service.id, {
      inspectRuntime: true,
    });
    expect(state.recoverableKeys).toEqual(["RECOVER_ME"]);
    const recovered = await client.services.revealEnv(project.id, service.id, {
      keys: ["RECOVER_ME", "NODE_VERSION", "YARN_VERSION"],
      environment: "production",
      source: "runtime",
      containerId: "legacy-api",
    });
    expect(recovered).toEqual({ RECOVER_ME: "keep-me" });
  });

  it.each(["absent", "empty"])(
    "repairs an %s legacy service deployment record transactionally after Apply",
    async (record) => {
      const active = (await repos.project.findById(project.id))!.activeDeploymentId!;
      if (record === "empty") await seedServiceDeployment(active, service, { containerId: null });
      await repos.service.recordEnvironmentApply({
        projectId: project.id,
        organizationId: owner.orgId,
        deploymentId: active,
        serviceId: service.id,
        expectedContainerId: null,
        previousContainerId: "legacy-api",
        containerId: "replacement-api",
        ip: "172.22.0.9",
        appliedAt: new Date(),
      });
      const rows = await repos.service.listByDeployment(active);
      expect(rows.filter((row) => row.serviceId === service.id)).toHaveLength(1);
      expect(rows.find((row) => row.serviceId === service.id)).toMatchObject({
        containerId: "replacement-api",
        status: "success",
        ip: "172.22.0.9",
      });
      expect((await repos.project.findById(project.id))!.activeDeploymentId).toBe(active);
    },
  );

  it("rolls back legacy bookkeeping if the service or active release no longer belongs to this apply", async () => {
    const active = (await repos.project.findById(project.id))!.activeDeploymentId!;
    const other = await seedProject(owner.orgId);
    const foreign = await seedService(other.id, { name: "foreign" });
    await expect(
      repos.service.recordEnvironmentApply({
        projectId: project.id,
        organizationId: owner.orgId,
        deploymentId: active,
        serviceId: foreign.id,
        expectedContainerId: null,
        previousContainerId: "legacy-api",
        containerId: "wrong-target",
        appliedAt: new Date(),
      }),
    ).rejects.toThrow("service changed");
    await setActive(project.id, (await seedDeployment(project)).id);
    await expect(
      repos.service.recordEnvironmentApply({
        projectId: project.id,
        organizationId: owner.orgId,
        deploymentId: active,
        serviceId: service.id,
        expectedContainerId: null,
        previousContainerId: "legacy-api",
        containerId: "stale-release",
        appliedAt: new Date(),
      }),
    ).rejects.toThrow("service changed");
    expect(await repos.service.listByDeployment(active)).toEqual([]);
  });

  it("saves only deliberate edits, retaining ciphertext, row identity and other scopes", async () => {
    await client.services.setEnvVars(project.id, service.id, {
      environment: "production",
      vars: [
        { key: "TOKEN", value: "keep-this-secret", isSecret: true },
        { key: "FLAG", value: "old" },
      ],
    });
    const before = await repos.project.listEnvVars(project.id, "production", service.id);
    const token = before.find((row) => row.key === "TOKEN")!;
    const flag = before.find((row) => row.key === "FLAG")!;
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [],
      upserts: [
        { sourceId: flag.id, key: "FLAG", value: "new" },
        { sourceId: null, key: "INLINE", value: "my-override" },
      ],
    });
    const after = await repos.project.listEnvVars(project.id, "production", service.id);
    expect(after.find((row) => row.key === "TOKEN")).toEqual(token);
    expect(after.map((row) => row.key).sort()).toEqual(["FLAG", "INLINE", "TOKEN"]);
    expect(after.find((row) => row.key === "INLINE")?.value).not.toBe("my-override");
    expect((await repos.service.findById(service.id))?.environment?.INLINE).toBe("compose-default");
    expect((await repos.project.listEnvVars(project.id, "production", null)).length).toBe(3);
  });

  it("keeps saved configuration editable for the control-plane service", async () => {
    const self = await seedProject(owner.orgId, { isControlPlane: true });
    const api = await seedService(self.id, { name: "api" });
    await client.services.mergeEnvVars(self.id, api.id, {
      environment: "production",
      deletes: [],
      upserts: [{ sourceId: null, key: "SETTING", value: "saved" }],
    });
    expect(
      await client.services.revealEnv(self.id, api.id, { source: "effective", keys: ["SETTING"] }),
    ).toEqual({ SETTING: "saved" });
  });

  it("keeps concurrent edits to different variables and rejects stale writes and deletes", async () => {
    await client.services.setEnvVars(project.id, service.id, {
      environment: "production",
      vars: [
        { key: "A", value: "a" },
        { key: "B", value: "b" },
      ],
    });
    const rows = await repos.project.listEnvVars(project.id, "production", service.id);
    const a = rows.find((row) => row.key === "A")!;
    const b = rows.find((row) => row.key === "B")!;
    await Promise.all([
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [],
        upserts: [{ key: "A", sourceId: a.id, value: "new-a" }],
      }),
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [],
        upserts: [{ key: "B", sourceId: b.id, value: "new-b" }],
      }),
    ]);
    await expect(
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [{ key: "A", sourceId: a.id }],
        upserts: [],
      }),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    await expect(
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [],
        upserts: [{ key: "B", sourceId: b.id, value: "stale" }],
      }),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    await expect(
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [],
        upserts: [{ key: "B", sourceId: null, value: "stale" }],
      }),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    expect(
      await client.services.revealEnv(project.id, service.id, {
        keys: ["A", "B"],
        source: "effective",
      }),
    ).toEqual({ A: "new-a", B: "new-b" });
  });

  it("preserves sensitivity when explicitly saving a masked inherited value", async () => {
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [],
      upserts: [{ key: "DATABASE_URL", sourceId: null, value: ENV_MASK }],
    });
    const row = (await repos.project.listEnvVars(project.id, "production", service.id))[0]!;
    expect(row.isSecret).toBe(true);
    expect(decrypt(row.value)).toBe("postgres://project-secret@db/app");
    expect(
      (await client.services.getEnvironment(project.id, service.id)).variables.find(
        (row) => row.key === "DATABASE_URL",
      ),
    ).toMatchObject({ source: "service", value: ENV_MASK, isSecret: true });
  });

  it("renames a masked secret without revealing or re-encrypting it, then restores inheritance when its override is removed", async () => {
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [],
      upserts: [{ key: "INLINE", sourceId: null, value: "private", isSecret: true }],
    });
    const original = (await repos.project.listEnvVars(project.id, "production", service.id))[0]!;
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [],
      upserts: [{ key: "RENAMED", sourceId: original.id, value: ENV_MASK, isSecret: true }],
    });
    const renamed = (await repos.project.listEnvVars(project.id, "production", service.id))[0]!;
    expect(renamed).toMatchObject({ key: "RENAMED", value: original.value });
    expect(decrypt(renamed.value)).toBe("private");
    expect(
      await client.services.revealEnv(project.id, service.id, {
        keys: ["INLINE"],
        source: "effective",
      }),
    ).toEqual({ INLINE: "compose-default" });
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [{ key: "RENAMED", sourceId: renamed.id }],
      upserts: [],
    });
    expect(
      (await client.services.getEnvironment(project.id, service.id)).variables.some(
        (row) => row.key === "RENAMED",
      ),
    ).toBe(false);
  });

  it("resolves missing interpolation from saved overrides and never wipes an explicit empty value", async () => {
    await repos.service.update(service.id, {
      environment: { REQUIRED: "${REQUIRED:?set it}", EMPTY: "compose" },
      advanced: { environmentTemplateKeys: ["REQUIRED"] },
    });
    const missing = await client.services.getEnvironment(project.id, service.id);
    expect(missing.missingRequired).toEqual(["REQUIRED"]);
    expect(missing.variables.find((row) => row.key === "REQUIRED")).toMatchObject({
      value: "",
      missing: true,
    });
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "production",
      deletes: [],
      upserts: [
        { key: "REQUIRED", sourceId: null, value: "saved" },
        { key: "EMPTY", sourceId: null, value: "" },
      ],
    });
    const saved = await client.services.getEnvironment(project.id, service.id);
    expect(saved.missingRequired).toEqual([]);
    expect(saved.variables.find((row) => row.key === "REQUIRED")).toMatchObject({
      source: "service",
      value: ENV_MASK,
    });
    expect(
      await client.services.revealEnv(project.id, service.id, {
        keys: ["EMPTY", "REQUIRED"],
        source: "effective",
      }),
    ).toEqual({ EMPTY: "", REQUIRED: "saved" });
  });

  it("uses the active deployment's scope and keeps production and preview edits separate", async () => {
    const preview = await seedDeployment(project, { environment: "preview" });
    await setActive(project.id, preview.id);
    await client.services.mergeEnvVars(project.id, service.id, {
      environment: "preview",
      deletes: [],
      upserts: [{ key: "PREVIEW_ONLY", value: "preview", sourceId: null }],
    });
    const state = await client.services.getEnvironment(project.id, service.id);
    expect(state.environment).toBe("preview");
    expect(state.variables.some((row) => row.key === "PREVIEW_ONLY")).toBe(true);
    expect(state.variables.some((row) => row.key === "PROJECT_ONLY")).toBe(false);
    const production = await client.services.getEnvironment(project.id, service.id, {
      environment: "production",
      inspectRuntime: true,
    });
    expect(production.status).toBe("not-deployed");
    expect(production.variables.some((row) => row.key === "PREVIEW_ONLY")).toBe(false);
  });

  it("rejects cross-service IDs and malformed input without changing stored values", async () => {
    const other = await seedService(project.id, { name: "worker" });
    await client.services.setEnvVars(project.id, other.id, {
      environment: "production",
      vars: [{ key: "TOKEN", value: "worker-secret", isSecret: true }],
    });
    const row = (await repos.project.listEnvVars(project.id, "production", other.id))[0]!;
    await expect(
      client.services.mergeEnvVars(project.id, service.id, {
        environment: "production",
        deletes: [],
        upserts: [{ key: "TOKEN", sourceId: row.id, value: ENV_MASK }],
      }),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    const response = await app.request(
      `/api/projects/${project.id}/services/${service.id}/environment?inspectRuntime=nonsense`,
      { headers: owner.auth },
    );
    expect(response.status).toBe(400);
    const outsider = await seedOwner();
    const denied = await app.request(
      `/api/projects/${project.id}/services/${service.id}/environment`,
      { headers: outsider.auth },
    );
    expect([403, 404]).toContain(denied.status);
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
  });

  const sharedEdit = () => ({
    environment: "production" as const, deletes: [],
    upserts: [{ key: "DB_PASSWORD", value: "rotated-secret", sourceId: null, isSecret: true }],
  });

  it("reviews anchored Compose references and derived values, then updates the shared source once", async () => {
    const parsed = parseComposeFile(`
x-backend: &backend
  DB_PASSWORD: \${DB_PASSWORD}
  DATABASE_URL: postgres://\${DB_PASSWORD}@db/app
services:
  api:
    environment: *backend
  worker:
    environment: *backend
`);
    await repos.service.update(service.id, {
      environment: parsed.services[0]!.environmentTemplates,
      advanced: parsed.services[0]!.advanced,
    });
    const worker = await seedService(project.id, {
      name: "worker", environment: parsed.services[1]!.environmentTemplates,
      advanced: parsed.services[1]!.advanced,
    });
    const independent = await seedService(project.id, {
      name: "independent", environment: { DB_PASSWORD: "project-secret" },
      advanced: { environmentTemplateKeys: [] },
    });
    await repos.project.bulkSetEnvVars(project.id, "preview", [{ key: "DB_PASSWORD", value: encrypt("preview-secret"), isSecret: true }], null);
    const input = sharedEdit();
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    expect(review.changes).toEqual([{
      key: "DB_PASSWORD", projectKey: "DB_PASSWORD",
      services: expect.arrayContaining([
        { id: service.id, name: "api", keys: ["DATABASE_URL", "DB_PASSWORD"] },
        { id: worker.id, name: "worker", keys: ["DATABASE_URL", "DB_PASSWORD"] },
      ]),
    }]);
    expect(review.changes[0]!.services).toHaveLength(2);
    expect(JSON.stringify(review)).not.toMatch(/rotated-secret|project-secret|postgres:\/\//);
    expect(deploymentRuntime.resolveDeploymentRuntimeForRead).not.toHaveBeenCalled();
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
    const result = await client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    });
    expect(result.affectedServices?.map((item) => item.id).sort()).toEqual([service.id, worker.id].sort());
    for (const target of [service, worker]) {
      expect(await repos.project.listEnvVars(project.id, "production", target.id)).toEqual([]);
      expect(await client.services.revealEnv(project.id, target.id, {
        source: "effective", keys: ["DB_PASSWORD", "DATABASE_URL"],
      })).toEqual({ DB_PASSWORD: "rotated-secret", DATABASE_URL: "postgres://rotated-secret@db/app" });
    }
    expect(await client.services.revealEnv(project.id, independent.id, { source: "effective", keys: ["DB_PASSWORD"] })).toEqual({ DB_PASSWORD: "project-secret" });
    const preview = await repos.project.listEnvVars(project.id, "preview", null);
    expect(decrypt(preview[0]!.value)).toBe("preview-secret");
    const changed = (await repos.project.listEnvVars(project.id, "production", null)).filter((row) => row.key === "DB_PASSWORD");
    expect(changed).toHaveLength(1);
    expect(changed[0]!.isSecret).toBe(true);
    expect(changed[0]!.value).not.toBe("rotated-secret");
  });

  it("supports direct aliases without guessing a source for literals, embedded URLs or service overrides", async () => {
    await repos.service.update(service.id, {
      environment: { ...service.environment, PASSWORD_ALIAS: "${DB_PASSWORD}" },
      advanced: { environmentTemplateKeys: ["DATABASE_URL", "PASSWORD_ALIAS"] },
    });
    const input = { ...sharedEdit(), upserts: [
      { key: "PASSWORD_ALIAS", value: "new-secret", sourceId: null },
      { key: "DATABASE_URL", value: "postgres://other/db", sourceId: null },
      { key: "SHARED", value: "new-literal", sourceId: null },
    ] };
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    expect(review.changes.map(({ key, projectKey }) => ({ key, projectKey }))).toEqual([{ key: "PASSWORD_ALIAS", projectKey: "DB_PASSWORD" }]);
    await client.services.mergeEnvVars(project.id, service.id, input);
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find((row) => row.key === "DB_PASSWORD")!.value)).toBe("project-secret");
    const overrides = await repos.project.listEnvVars(project.id, "production", service.id);
    const alias = overrides.find((row) => row.key === "PASSWORD_ALIAS")!;
    expect((await client.services.reviewEnvVars(project.id, service.id, {
      ...sharedEdit(), upserts: [{ key: alias.key, value: "again", sourceId: alias.id }],
    })).changes).toEqual([]);
  });

  it("rejects a stale shared review before applying any local or shared edits", async () => {
    const input = { ...sharedEdit(), upserts: [...sharedEdit().upserts, { key: "LOCAL", value: "must-not-save", sourceId: null }] };
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    await repos.project.mergeEnvVars(project.id, "production", [{ key: "DB_PASSWORD", value: encrypt("concurrent"), isSecret: true }], [], null);
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find((row) => row.key === "DB_PASSWORD")!.value)).toBe("concurrent");
  });

  it("rechecks sources inside the write transaction when configuration changes after validation", async () => {
    const input = sharedEdit();
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    const merge = repos.project.mergeEnvVarScopes.bind(repos.project);
    vi.spyOn(repos.project, "mergeEnvVarScopes").mockImplementationOnce(async (...args) => {
      await repos.service.update(service.id, { environment: { DB_PASSWORD: "pinned-after-review" }, advanced: { environmentTemplateKeys: [] } });
      return merge(...args);
    });
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find((row) => row.key === "DB_PASSWORD")!.value)).toBe("project-secret");
  });

  it("requires project write access even when a caller reuses an owner's shared review", async () => {
    const token = mintPatToken();
    const pat = await repos.personalAccessToken.create({ userId: owner.userId, organizationId: owner.orgId,
      name: "Project reader", tokenPrefix: token.tokenPrefix, tokenHash: token.tokenHash,
      readOnly: false, scoped: true, expiresAt: null });
    await repos.patGrant.createMany(pat.id, [{ resourceType: "project", resourceId: project.id, permissions: ["read"] }]);
    const limited = new OpenshipClient({ baseUrl: "http://openship.test", token: token.token,
      organizationId: owner.orgId, fetch: ((url, init) => app.request(url as string, init)) as typeof fetch });
    const input = sharedEdit();
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    await expect(limited.services.reviewEnvVars(project.id, service.id, input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(limited.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const outsider = await seedOwner();
    const denied = await app.request(`/api/projects/${project.id}/services/${service.id}/env/review`, {
      method: "POST", headers: { ...outsider.auth, "content-type": "application/json" }, body: JSON.stringify(input),
    });
    expect([403, 404]).toContain(denied.status);
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find((row) => row.key === "DB_PASSWORD")!.value)).toBe("project-secret");
  });

  it("requires consistent values when two edited aliases share one source", async () => {
    await repos.service.update(service.id, { environment: { ALIAS: "${DB_PASSWORD}" }, advanced: { environmentTemplateKeys: ["ALIAS"] } });
    const input = { ...sharedEdit(), upserts: [...sharedEdit().upserts, { key: "ALIAS", value: "different", sourceId: null }] };
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD", "ALIAS"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_SHARED_CONFLICT" });
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
  });

  it("saves shared and local edits together, without treating conditional or embedded values as shared", async () => {
    await repos.service.update(service.id, {
      environment: { ALIAS: "${DB_PASSWORD}", CONDITIONAL: "${DB_PASSWORD:+enabled}", FALLBACK: "${PROJECT_ONLY:-default}" },
      advanced: { environmentTemplateKeys: ["ALIAS", "CONDITIONAL", "FALLBACK"] },
    });
    const input = { ...sharedEdit(), upserts: [
      ...sharedEdit().upserts,
      { key: "ALIAS", value: "local-alias", sourceId: null },
      { key: "CONDITIONAL", value: "disabled", sourceId: null },
      { key: "FALLBACK", value: "", sourceId: null },
    ] };
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    expect(review.changes.map(({ key }) => key)).toEqual(["DB_PASSWORD", "ALIAS"]);
    await client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    });
    expect(await client.services.revealEnv(project.id, service.id, { source: "effective", keys: input.upserts.map(row => row.key) })).toEqual({
      DB_PASSWORD: "rotated-secret", ALIAS: "local-alias", CONDITIONAL: "disabled", FALLBACK: "",
    });
    expect((await repos.project.listEnvVars(project.id, "production", service.id)).map(row => row.key).sort()).toEqual(["ALIAS", "CONDITIONAL", "FALLBACK"]);
  });

  it("rejects a local override that would change the selected shared alias's requested value", async () => {
    await repos.service.update(service.id, { environment: { ALIAS: "${DB_PASSWORD}" }, advanced: { environmentTemplateKeys: ["ALIAS"] } });
    const input = { ...sharedEdit(), upserts: [...sharedEdit().upserts, { key: "ALIAS", value: "different", sourceId: null }] };
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["ALIAS"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_SHARED_CONFLICT" });
    expect(await repos.project.listEnvVars(project.id, "production", service.id)).toEqual([]);
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find(row => row.key === "DB_PASSWORD")!.value)).toBe("project-secret");
  });

  it("rejects reusing a review for a changed payload or changed set of services", async () => {
    const input = sharedEdit();
    const review = await client.services.reviewEnvVars(project.id, service.id, input);
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, upserts: [{ ...input.upserts[0]!, value: "not-reviewed" }],
      shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    await seedService(project.id, { name: "new-consumer" });
    await expect(client.services.mergeEnvVars(project.id, service.id, {
      ...input, shared: { keys: ["DB_PASSWORD"], revision: review.revision },
    })).rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    expect(decrypt((await repos.project.listEnvVars(project.id, "production", null)).find(row => row.key === "DB_PASSWORD")!.value)).toBe("project-secret");
  });
});
