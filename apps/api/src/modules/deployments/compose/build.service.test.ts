import { existsSync, readdirSync } from "node:fs";
import { encrypt } from "@repo/platform/engine/lib/encryption";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { BuildLogger, CloudDockerRuntime, DEFAULT_RESOURCE_CONFIG, type BuildConfig } from "@repo/adapters";
import { generateDockerfile } from "../../../../../../packages/adapters/src/runtime/docker-build-plan";
import type { BuildConfigSnapshotLike } from "@repo/platform/engine/modules/deployments/build-config";
import { describe, expect, it, vi } from "vitest";

// buildComposeImages reads the project's services from the DB and broadcasts SSE
// status. Both are side effects the inline-build materialization contract does not
// depend on — stub them so the test exercises ONLY the materialize/COPY path.
// (Importing the real @repo/db would also risk the PGlite single-instance lock.)
const { listByProjectMock, getEnvMapMock } = vi.hoisted(() => ({
  listByProjectMock: vi.fn(), getEnvMapMock: vi.fn(async () => ({})),
}));
vi.mock("@repo/db", () => ({
  repos: { project: { getEnvMap: getEnvMapMock }, service: { listByProject: listByProjectMock, startServiceDeploymentTiming: vi.fn(async () => {}) } },
}));
vi.mock("@repo/platform/engine/modules/deployments/session-manager", () => ({
  broadcastServiceStatus: vi.fn(),
  broadcastInstallPhase: vi.fn(),
}));

import { buildComposeImages, resolveComposeBuildArgs, resolveComposeImage } from "@repo/platform/engine/modules/deployments/compose/build.service";

/**
 * These pin the AUTHOR-FACING contract of an inline catalog build (`advanced.build`):
 * the Dockerfile + `files[]` are materialized on the orchestrator under a per-service
 * subdir whose name is `sanitizeComposeImageName(service.name)`, inside ONE shared
 * context root, and `docker build` runs with that shared root as context. So a
 * template author writes `COPY <service-name>/<file>` — the subdir IS the public COPY
 * prefix. If the subdir scheme ever changes, every authored inline-build Dockerfile
 * breaks at `docker build` (COPY source not found) while the catalog string-match
 * tests stay green; this file is the regression guard against that silent break.
 *
 * The subdir rides in `dockerfilePath`, NOT `rootDirectory`, and that split is load
 * bearing: docker builds with the whole context dir, while cloud tars up
 * `rootDirectory` alone (cloud.ts resolveDockerfileBuildSource). Moving the subdir
 * into `rootDirectory` keeps docker working and silently breaks every COPY on cloud.
 */

const SNAPSHOT = {
  repoUrl: "",
  branch: "main",
  framework: "docker",
  buildImage: "",
  runtimeImage: "",
  packageManager: "",
  installCommand: "",
  buildCommand: "",
  outputDirectory: "",
  productionPaths: [] as string[],
  rootDirectory: "",
  port: 3000,
  startCommand: "",
  hasServer: true,
  hasBuild: false,
};

type InlineBuild = { dockerfile: string; files?: { path: string; content: string }[] };

// Only the fields buildComposeImages actually reads off a service row.
function inlineService(name: string, build: InlineBuild, id = name) {
  return {
    id,
    name,
    enabled: true,
    image: null,
    build: null,
    advanced: { build },
    framework: null,
    buildCommand: null,
    startCommand: null,
    rootDirectory: null,
    dockerfile: null,
  };
}

/** A compose row that builds from a directory in the linked repo. */
function repoService(
  overrides: Partial<{
    name: string;
    id: string;
    kind: string;
    build: string | null;
    dockerfile: string | null;
    buildArgs: Record<string, string | null> | null;
    rootDirectory: string | null;
    buildCommand: string | null;
    startCommand: string | null;
    framework: string | null;
    advanced: { buildArgTemplateKeys?: string[] } | null;
  }> = {},
) {
  // Spread, not `??` per field: an explicit `build: null` (a monorepo row) has to
  // survive, and `??` would restore the default.
  return {
    id: "svc-1",
    name: "dinohash",
    enabled: true,
    image: null,
    advanced: null,
    kind: "compose",
    build: "dinohash-service",
    dockerfile: "Dockerfile",
    rootDirectory: null,
    framework: null,
    buildCommand: null,
    startCommand: null,
    ...overrides,
  };
}

/** Materialized context roots currently sitting in os.tmpdir() (leak detector). */
function catalogTempRoots(): string[] {
  return readdirSync(tmpdir()).filter((n) => n.startsWith("openship-catalog-build-"));
}

type Captured = { config: BuildConfig; serviceName: string };

/**
 * Drive buildComposeImages with a FAKE runtime.buildImages that (a) captures each
 * service's resolved BuildConfig and (b) hands the materialized context root to
 * `onContext` while it still exists on disk — the `finally` rm's the temp root the
 * moment buildComposeImages returns, so any disk assertion must run inside here.
 */
async function run(
  services: unknown[],
  onContext?: (root: string, item: Captured) => void | Promise<void>,
  snapshotOverrides?: Partial<BuildConfigSnapshotLike>,
  buildEnvVars: Record<string, string> = {},
  imageRefFor?: (item: Captured) => string,
  composeInterpolationEnv: Record<string, string> = buildEnvVars,
  options: { cloud?: boolean; targetServiceIds?: Set<string>; refreshServiceIds?: Set<string>;
    clone?: Pick<BuildConfig, "gitToken" | "gitTokenIdentity" | "gitTokenRepositories">;
    buildResources?: BuildConfig["resources"]; onBuildMeasured?: (durationMs: number) => void } = {},
) {
  listByProjectMock.mockResolvedValue(services);
  const captured: Captured[] = [];
  const runtime = {
    name: options.cloud ? "cloud" : "docker",
    prepareComposeSource: vi.fn(async (_config: BuildConfig) => {}),
    build: vi.fn(),
    buildImages: vi.fn(async (items: Array<Record<string, unknown>>) => {
      for (const item of items) {
        const entry: Captured = {
          config: item.config as BuildConfig,
          serviceName: item.serviceName as string,
        };
        captured.push(entry);
        const root = entry.config.localPath;
        if (root && onContext) await onContext(root, entry);
        (item.onResult as (r: unknown) => void)({
          sessionId: "s",
          status: "running",
          imageRef: imageRefFor?.(entry) ?? `img/${entry.serviceName}`,
        });
      }
    }),
  };
  if (options.cloud) Object.setPrototypeOf(runtime, CloudDockerRuntime.prototype);

  const result = await buildComposeImages({
    // Only the fields the function reads; the rest of the graph is stubbed.
    project: {
      id: "p1",
      slug: "app",
      name: "app",
      localPath: null,
      workspacePrepareCommand: null,
    } as never,
    dep: { id: "d1", branch: "main", commitSha: null, trigger: "deploy", meta: null } as never,
    runtime: runtime as never,
    logger: new BuildLogger(() => {}),
    snapshot: { ...SNAPSHOT, ...snapshotOverrides } as never,
    buildSessionId: "sess",
    composeInterpolationEnv,
    buildEnvVars,
    buildResources: options.buildResources ?? DEFAULT_RESOURCE_CONFIG,
    ...options.clone,
    targetServiceIds: options.targetServiceIds,
    refreshServiceIds: options.refreshServiceIds,
    onBuildMeasured: options.onBuildMeasured,
  });
  return { result, captured, prepareSource: runtime.prepareComposeSource };
}

function runCloud(services: unknown[], snapshot?: Partial<BuildConfigSnapshotLike>, options?: {
  targetServiceIds?: Set<string>; refreshServiceIds?: Set<string>;
}) {
  return run(services, undefined, snapshot, {}, undefined, {}, { ...options, cloud: true });
}

describe("service build phase measurement", () => {
  it("records the shared wall clock across service builds rather than adding their durations", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const measured = vi.fn();
    try {
      const { result } = await run([
        inlineService("first", { dockerfile: "FROM scratch" }),
        inlineService("second", { dockerfile: "FROM scratch" }),
      ], (_root, item) => {
        now.mockReturnValue(item.serviceName === "first" ? 2000 : 3500);
      }, undefined, {}, undefined, {}, { onBuildMeasured: measured });
      expect(result.durationMs).toBe(2500);
      expect(measured).toHaveBeenCalledExactlyOnceWith(2500);
    } finally {
      now.mockRestore();
    }
  });

  it("freezes elapsed build time when the runtime throws instead of returning a result", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const measured = vi.fn();
    try {
      await expect(run([
        inlineService("broken", { dockerfile: "FROM scratch" }),
      ], () => {
        now.mockReturnValue(4500);
        throw new Error("Build transport disconnected");
      }, undefined, {}, undefined, {}, { onBuildMeasured: measured })).rejects.toThrow("Build transport disconnected");
      expect(measured).toHaveBeenCalledExactlyOnceWith(3500);
    } finally {
      now.mockRestore();
    }
  });
});

describe("shared host build budget", () => {
  it.each([true, false])("forwards the resolved host budget to every sequential build (Cloud: %s)", async cloud => {
    const buildResources = { cpuCores: 0.5, memoryMb: 768, diskMb: 8192 };
    const { captured } = await run([
      repoService({ name: "api", id: "api" }), repoService({ name: "web", id: "web" }),
    ], undefined, undefined, {}, undefined, {}, { cloud, buildResources });
    expect(captured.map(item => [item.serviceName, item.config.resources])).toEqual([
      ["api", buildResources], ["web", buildResources],
    ]);
  });
});

describe("Cloud Docker uses the shared Compose source planner", () => {
  it("keeps the authorized repository and account on shared and per-service clones", async () => {
    const repoUrl = "https://git.example.com/team/private.git";
    const clone = {
      gitToken: "fixture-token",
      gitTokenIdentity: { username: "deploy-bot", repoUrl },
      gitTokenRepositories: ["private"],
    };
    const { captured, prepareSource } = await run(
      [repoService()], undefined, { repoUrl }, {}, undefined, {}, { cloud: true, clone },
    );
    expect(prepareSource.mock.calls[0]![0]).toMatchObject({ repoUrl, ...clone });
    expect(captured[0]!.config).toMatchObject({ repoUrl, ...clone });
  });

  it("sends inline files into one shared workspace context without an API-host source path", async () => {
    const before = catalogTempRoots();
    const { captured, prepareSource } = await runCloud([
      inlineService("web", { dockerfile: "FROM alpine\nCOPY web/config /config", files: [{ path: "config", content: "configured" }] }),
      inlineService("worker", { dockerfile: "FROM alpine\nCOPY worker/job.sh /job.sh", files: [{ path: "job.sh", content: "echo job" }] }),
    ]);
    expect(captured).toHaveLength(2);
    expect(catalogTempRoots()).toEqual(before);
    expect(prepareSource).toHaveBeenCalledOnce();
    const source = prepareSource.mock.calls[0]![0];
    expect(source.localPath).toBeUndefined();
    expect(source.inlineSourceFiles).toEqual([
      { path: "web/Dockerfile", content: "FROM alpine\nCOPY web/config /config" },
      { path: "web/config", content: "configured" },
      { path: "worker/Dockerfile", content: "FROM alpine\nCOPY worker/job.sh /job.sh" },
      { path: "worker/job.sh", content: "echo job" },
    ]);
    for (const { config, serviceName } of captured) {
      expect(config.localPath).toBeUndefined();
      expect(config.inlineSourceFiles).toBe(source.inlineSourceFiles);
      expect(config.dockerfilePath).toBe(`${serviceName}/Dockerfile`);
    }
  });

  it("does not stage a repository for image-only deployments or retained-image rollback", async () => {
    const imageOnly = await runCloud([{ ...repoService({ build: null }), image: "nginx:alpine" }], { repoUrl: "https://github.com/acme/private" });
    expect(imageOnly.prepareSource).not.toHaveBeenCalled();
    const retained = await runCloud([repoService()], { handoverImages: { dinohash: "openship/app:bld_retained" } });
    expect(retained.prepareSource).not.toHaveBeenCalled();
    expect(retained.captured).toEqual([]);
    expect(retained.result.imageRefs.get("svc-1")).toBe("openship/app:bld_retained");
  });

  it("submits only the changed source to the cloud builder alongside an image-only service", async () => {
    const { captured, result } = await runCloud([
      repoService({ id: "web", name: "web", build: "./web" }),
      repoService({ id: "api", name: "api", build: "./api" }),
      { ...repoService({ id: "db", name: "db", build: null }), image: "postgres:16" },
    ], { repoUrl: "https://github.com/acme/private" }, { targetServiceIds: new Set(["web", "db"]) });
    expect(result.buildFailures.size).toBe(0);
    expect(captured.map(item => item.serviceName)).toEqual(["web"]);
    expect(result.imageRefs.has("api")).toBe(false);
  });

  it("skips an untouched source-built sibling when only an image service is selected", async () => {
    const { prepareSource, captured } = await runCloud([
      repoService(), { ...repoService({ id: "image", name: "cache", build: null }), image: "redis:alpine" },
    ], { repoUrl: "https://github.com/acme/private" }, { targetServiceIds: new Set(["image"]) });
    expect(prepareSource).not.toHaveBeenCalled();
    expect(captured).toEqual([]);
  });

  it("prepares a relative mount for a retained image without rebuilding it", async () => {
    const { prepareSource, captured } = await runCloud([
      { ...repoService(), volumes: ["./config:/config:ro"] },
    ], { repoUrl: "https://github.com/acme/private", rootDirectory: "deploy", handoverImages: { dinohash: "openship/app:bld_retained" } });
    expect(prepareSource).toHaveBeenCalledOnce();
    expect(prepareSource.mock.calls[0]![0]).toMatchObject({ rootDirectory: "deploy", repoUrl: "https://github.com/acme/private" });
    expect(captured).toEqual([]);
  });

  it("preserves the uploaded source identity and Compose directory for the shared builder", async () => {
    const { prepareSource, captured } = await runCloud([repoService({ build: "../api" })], {
      localPath: "/uploads/upload-a", rootDirectory: "deploy",
    });
    expect(prepareSource.mock.calls[0]![0]).toMatchObject({ localPath: "/uploads/upload-a", rootDirectory: "deploy" });
    expect(captured[0]!.config).toMatchObject({ localPath: "/uploads/upload-a", rootDirectory: "api", buildContextDirectory: "api" });
  });

  it("can restore inline configuration mounts without rebuilding the retained image", async () => {
    const { prepareSource, captured } = await runCloud([
      { ...inlineService("web", { dockerfile: "FROM alpine", files: [{ path: "config", content: "v1" }] }), volumes: ["./web/config:/config:ro"] },
    ], { handoverImages: { web: "openship/web:bld_v1" } });
    expect(captured).toEqual([]);
    expect(prepareSource.mock.calls[0]![0].inlineSourceFiles).toContainEqual({ path: "web/config", content: "v1" });
  });

  it("stages an inline sibling's files for a selected image service without rebuilding the sibling", async () => {
    const { prepareSource, captured } = await runCloud([
      inlineService("web", { dockerfile: "FROM alpine", files: [{ path: "config", content: "v1" }] }),
      { ...repoService({ id: "sidecar", name: "sidecar", build: null }), image: "nginx:alpine", volumes: ["./web/config:/config:ro"] },
    ], { handoverImages: { web: "openship/web:bld_v1" } }, { targetServiceIds: new Set(["sidecar"]) });
    expect(captured).toEqual([]);
    expect(prepareSource.mock.calls[0]![0].inlineSourceFiles).toContainEqual({ path: "web/config", content: "v1" });
  });

  it.each(["../escape", "/etc/passwd", "..\\escape"])("rejects inline source escape %s before accessing the workspace", async path => {
    await expect(runCloud([inlineService("web", { dockerfile: "FROM alpine", files: [{ path, content: "invalid" }] })])).rejects.toThrow("Invalid build file path");
  });
});

describe("prebuilt registry images (#878)", () => {
  it("keeps retained artifacts local and acquires force-pulled registry digests before cutover", async () => {
    const image = `docker.io/library/node@sha256:${"a".repeat(64)}`;
    const service = { ...repoService({ build: null }), image: "node:22-alpine" };
    const retained = await run([service], undefined, { handoverImages: { dinohash: image } });
    expect(retained.result.preparedLocalImages.get("svc-1")).toBe(image);
    const patch = await run([service], undefined, { handoverImages: { dinohash: image },
      forcePullImages: true,
    });
    expect(patch.captured).toEqual([]);
    expect(patch.result.imageRefs.get("svc-1")).toBe(image);
    expect(patch.result.preparedLocalImages.size).toBe(0);
  });

  it("keeps an image-only GHCR reference without invoking a source build", async () => {
    const image = "ghcr.io/acme/web:sha-abc123";
    const { result, captured } = await run([{ ...repoService({ build: null }), image }]);
    expect(captured).toEqual([]);
    expect(result.imageRefs.get("svc-1")).toBe(image);
    expect(result.builtImageRefs.size).toBe(0);
    expect(result.externalCount).toBe(1);
  });

  it("honors an explicit source build even when the service also names an image", async () => {
    const { result, captured } = await run([{ ...repoService(), image: "ghcr.io/acme/web:latest" }]);
    expect(captured).toHaveLength(1);
    expect(result.builtImageRefs.size).toBe(1);
    expect(result.externalCount).toBe(0);
  });
});

describe.each([false, true])("monorepo runtime selection (cloud=%s)", (cloud) => {
  it("isolates each app’s frozen runtime install step from later edits, siblings and repository Dockerfiles", async () => {
    const services = ["worker", "api"].map(name => ({
      ...repoService({ id: name, name, kind: "monorepo", build: null, dockerfile: null, framework: "node", startCommand: "node server.js" }),
      runtimeInstallCommand: "echo later",
    }));
    const defaults = { kind: "monorepo" as const, ports: [], volumes: [], dependsOn: [], environment: {} };
    const { captured } = await run([...services, repoService()], undefined, {
      runtimeInstallCommand: "echo primary",
      composeServices: [
        { ...defaults, name: "worker", runtimeInstallCommand: "echo frozen" },
        { ...defaults, name: "api" },
      ],
    }, {}, undefined, {}, { cloud });
    expect(Object.fromEntries(captured.map(item => [item.serviceName, item.config.runtimeInstallCommand]))).toEqual({
      worker: "echo frozen", api: undefined, dinohash: undefined,
    });
  });

  it.each([[".", "app-service"], ["frontend.v2", "app-frontend.v2"]])(
    "generates a Docker image repository for the service %s",
    async (name, slug) => {
      const { captured } = await run([repoService({
        name, kind: "monorepo", build: null, dockerfile: null, framework: "node",
        buildCommand: "npm run build", startCommand: "node server.js",
      })], undefined, undefined, {}, undefined, {}, { cloud });
      expect(captured[0].config.slug).toBe(slug);
    },
  );

  it.each(["node", null])("builds a runnable Node image with framework %s", async (framework) => {
    const { captured } = await run([{
      ...repoService({
        kind: "monorepo", build: null, dockerfile: null, framework,
        buildCommand: "npm run build", startCommand: "node server.js",
      }),
      buildImage: "node:22-bookworm-slim", packageManager: "npm",
    }], undefined, {
      framework: "unknown", buildImage: "ubuntu:22.04", runtimeImage: "ubuntu:22.04",
    }, {}, undefined, {}, { cloud });

    const config = captured[0].config;
    expect(config.buildImage).toBe("node:22-bookworm-slim");
    expect(config.runtimeImage).toBe(config.buildImage);
    const dockerfile = generateDockerfile(config);
    expect(dockerfile).toContain("FROM node:22-bookworm-slim");
    expect(dockerfile).not.toMatch(/FROM (?:ubuntu|undefined)/);
    expect(dockerfile).toContain("node server.js");
  });

  it("fills an absent builder from the sub-app stack", async () => {
    const { captured } = await run([repoService({
      kind: "monorepo", build: null, dockerfile: null, framework: "node",
      buildCommand: "npm run build", startCommand: "node server.js",
    })], undefined, { framework: "unknown", buildImage: undefined, runtimeImage: "ubuntu:22.04" },
    {}, undefined, {}, { cloud });
    expect(captured[0].config).toMatchObject({ buildImage: "node:22", runtimeImage: "node:22" });
    expect(generateDockerfile(captured[0].config)).not.toContain("FROM undefined");
  });
});

describe("buildComposeImages — static artifact provenance", () => {
  it("records an inherited static sub-app's exact host artifact", async () => {
    const artifact = "/opt/openship/static/.builds/sess-svc-static";
    const { result } = await run(
      [
        repoService({
          id: "svc-static",
          name: "web",
          kind: "monorepo",
          build: null,
          dockerfile: null,
          framework: null,
          buildCommand: null,
          startCommand: null,
        }),
      ],
      undefined,
      { framework: "vite", buildCommand: "npm run build", startCommand: "" },
      {},
      () => artifact,
    );

    expect(result.imageRefs.get("svc-static")).toBe(artifact);
    expect(result.staticArtifactRefs.get("svc-static")).toBe(artifact);
    expect(result.staticServiceIds.has("svc-static")).toBe(true);
  });

  it("rejects an absolute configured image before it can become an artifact", async () => {
    const service = {
      ...repoService({ id: "svc-image", name: "image", build: null, dockerfile: null }),
      image: "/etc",
    };
    const { result } = await run([service]);

    expect(result.imageRefs.has("svc-image")).toBe(false);
    expect(result.buildFailures.get("svc-image")).toMatch(/repository path component/i);
    expect(result.staticArtifactRefs.has("svc-image")).toBe(false);
    expect(result.staticServiceIds.has("svc-image")).toBe(false);
  });
});

describe("buildComposeImages — inline catalog build materialization", () => {
  it("materializes the Dockerfile + files under the sanitized service-name subdir and points the build config at the shared root", async () => {
    const dockerfile =
      'FROM alpine\nCOPY compute/hello.sh /hello.sh\nRUN chmod +x /hello.sh\nENTRYPOINT ["/hello.sh"]\n';
    let rootSeen = "";
    const disk: Record<string, string> = {};

    const { result, captured } = await run(
      [
        inlineService("compute", {
          dockerfile,
          files: [
            { path: "hello.sh", content: "echo hi\n" },
            { path: "conf/app.toml", content: "x=1\n" }, // nested path → dirname mkdir
          ],
        }),
      ],
      async (root) => {
        rootSeen = root;
        disk.dockerfile = await readFile(join(root, "compute", "Dockerfile"), "utf-8");
        disk.hello = await readFile(join(root, "compute", "hello.sh"), "utf-8");
        disk.nested = await readFile(join(root, "compute", "conf", "app.toml"), "utf-8");
      },
    );

    expect(captured).toHaveLength(1);
    const cfg = captured[0].config;
    // Source is the shared orchestrator temp root, not a repo clone.
    expect(cfg.localPath).toBe(rootSeen);
    expect(isAbsolute(cfg.localPath!)).toBe(true);
    expect(cfg.localPath).toContain("openship-catalog-build-");
    // The context stays the SHARED ROOT; the subdir — the author-facing COPY prefix
    // — rides in the Dockerfile path, so `COPY compute/…` resolves on every runtime.
    expect(cfg.rootDirectory).toBe("");
    expect(cfg.dockerfilePath).toBe("compute/Dockerfile");

    // Materialized exactly where `COPY compute/<file>` expects it.
    expect(disk.dockerfile).toBe(dockerfile);
    expect(disk.hello).toBe("echo hi\n");
    expect(disk.nested).toBe("x=1\n");

    expect(result.imageRefs.get("compute")).toBe("img/compute");

    // The temp root is removed once the build phase completes (no leak).
    expect(existsSync(rootSeen)).toBe(false);
  });

  it("sanitizes a service name with caps/spaces into the COPY-prefix subdir", async () => {
    let existedAtSubdir = false;
    const { captured } = await run(
      [
        inlineService(
          "My Compute",
          { dockerfile: "FROM alpine\n", files: [{ path: "x", content: "y" }] },
          "svc-1",
        ),
      ],
      (root) => {
        existedAtSubdir = existsSync(join(root, "my-compute", "x"));
      },
    );
    expect(captured[0].config.dockerfilePath).toBe("my-compute/Dockerfile");
    expect(existedAtSubdir).toBe(true);
  });

  it("rejects a service name that sanitizes to a parent ref, leaving no temp root behind", async () => {
    // sanitizeComposeImageName preserves dots, so ".." survives it — and the subdir is
    // joined onto the shared root, so an unguarded ".." writes the Dockerfile and every
    // context file into os.tmpdir(), one level ABOVE the dir cleanup() removes.
    const before = catalogTempRoots();
    await expect(
      run([
        inlineService("..", { dockerfile: "FROM alpine\n", files: [{ path: "x", content: "y" }] }),
      ]),
    ).rejects.toThrow(/invalid build-context subdir "\.\."/);
    expect(catalogTempRoots()).toEqual(before);
  });

  it("rejects two inline services whose names sanitize to the same subdir", async () => {
    await expect(
      run([
        inlineService("compute", { dockerfile: "FROM alpine\n" }, "a"),
        inlineService("Compute", { dockerfile: "FROM alpine\n" }, "b"),
      ]),
    ).rejects.toThrow(/both map to build-context subdir "compute"/);
  });

  it("rejects a context file path that escapes its service dir, leaving no temp root behind", async () => {
    // The throw lands AFTER mkdtemp, so this also pins the try/finally placement:
    // a materialize failure must not leak one temp dir per failed deploy.
    const before = catalogTempRoots();
    await expect(
      run([
        inlineService("compute", {
          dockerfile: "FROM alpine\n",
          files: [{ path: "../evil.sh", content: "x" }],
        }),
      ]),
    ).rejects.toThrow(/Invalid build file path "\.\.\/evil\.sh"/);
    expect(catalogTempRoots()).toEqual(before);
  });

  it("rejects an inline build blob with no Dockerfile contents", async () => {
    await expect(run([inlineService("compute", { dockerfile: "" })])).rejects.toThrow(
      /no Dockerfile contents/,
    );
  });

  it("rejects an inline build mixed with a repo-built service in the same batch", async () => {
    // Both would build from ONE shared tree (specs[0]'s), so the inline service
    // would fall through to the repo's root Dockerfile — reject instead.
    const repoService = {
      ...inlineService("api", { dockerfile: "" }, "b"),
      advanced: {},
      build: "./api",
    };
    await expect(
      run([inlineService("compute", { dockerfile: "FROM alpine\n" }, "a"), repoService]),
    ).rejects.toThrow(/can't be built alongside repo-built services \(api\)/);
  });

  it("allows a context filename that merely starts with dots (not a parent ref)", async () => {
    let existed = false;
    await run(
      [
        inlineService("compute", {
          dockerfile: "FROM alpine\n",
          files: [{ path: "..keep", content: "x" }],
        }),
      ],
      (root) => {
        existed = existsSync(join(root, "compute", "..keep"));
      },
    );
    expect(existed).toBe(true);
  });
});

/**
 * #634. `build` is a build CONTEXT — the DB column, the wire schema, the docs and the
 * dashboard label all say so — but the produced BuildConfig only carried it as
 * `rootDirectory`, which the docker runtime reads as "a subdir inside a whole-repo
 * context". So the service's own `COPY requirements.txt` resolved at the repo root.
 * These pin the producer side: which rows get a narrowed context, and which must not.
 */
describe("buildComposeImages — declared build context", () => {
  it("uses each service's encrypted saved environment for its own build", async () => {
    getEnvMapMock.mockResolvedValueOnce({ API_SECRET: encrypt("api-only"), PORT: encrypt("3000") });
    getEnvMapMock.mockResolvedValueOnce({ WORKER_SECRET: encrypt("worker-only"), PORT: encrypt("8000") });
    const { captured } = await run([
      repoService({ id: "api", name: "api", build: "." }),
      repoService({ id: "worker", name: "worker", build: "." }),
    ], undefined, undefined, { SHARED: "shared" });
    expect(captured.map(({ config }) => config.envVars)).toEqual([
      { SHARED: "shared", API_SECRET: "api-only", PORT: "3000" },
      { SHARED: "shared", WORKER_SECRET: "worker-only", PORT: "8000" },
    ]);
  });

  it("#795 carries project env into the posted root-Dockerfile setup without duplicate service env", async () => {
    const projectEnv = {
      DATABASE_URI: "postgres://db/app",
      PAYLOAD_SECRET: "payload-secret",
      SERVER_URL: "https://admin.example.com",
      R4_SECRET_KEY: "r4-secret",
    };
    const { captured } = await run(
      [
        repoService({
          id: "svc-admin",
          name: "admin",
          build: ".",
          dockerfile: "Dockerfile",
        }),
      ],
      undefined,
      undefined,
      projectEnv,
    );

    expect(captured[0]?.config.envVars).toEqual(projectEnv);
    // The shared adapter resolver turns envVars into Docker --build-arg values;
    // a duplicate services[].env or services[].buildArgs block is not required.
    expect(captured[0]?.config.buildArgs).toBeUndefined();
  });

  it("isolates build args for services sharing one context and Dockerfile (#689)", async () => {
    const shared = {
      build: "../../",
      dockerfile: "services/shared/Dockerfile",
    };
    const { captured } = await run(
      [
        repoService({
          id: "svc-api",
          name: "api",
          ...shared,
          buildArgs: {
            APP_PACKAGE: "@myorg/api",
            SHARED_VERSION: null,
            CHANNEL: "${RELEASE_CHANNEL:-stable}",
            VERSIONED: "pkg-${SHARED_VERSION}",
          },
          advanced: { buildArgTemplateKeys: ["CHANNEL", "VERSIONED"] },
        }),
        repoService({
          id: "svc-worker",
          name: "worker",
          ...shared,
          buildArgs: { APP_PACKAGE: "@myorg/worker", UNSET: null },
        }),
      ],
      undefined,
      { rootDirectory: "deploy/docker-compose" },
      { SHARED_VERSION: "1.2.3" },
    );

    expect(captured).toHaveLength(2);
    expect(captured.map(({ config }) => config.buildContextDirectory)).toEqual(["", ""]);
    expect(captured.map(({ config }) => config.dockerfilePath)).toEqual([
      "services/shared/Dockerfile",
      "services/shared/Dockerfile",
    ]);
    expect(captured[0].config.buildArgs).toEqual({
      APP_PACKAGE: "@myorg/api",
      SHARED_VERSION: "1.2.3",
      CHANNEL: "stable",
      VERSIONED: "pkg-1.2.3",
    });
    expect(captured[1].config.buildArgs).toEqual({ APP_PACKAGE: "@myorg/worker" });
  });

  it("reports missing required build-arg variables without values", () => {
    expect(() =>
      resolveComposeBuildArgs({ TOKEN: "${BUILD_TOKEN:?set BUILD_TOKEN}" }, {}, ["TOKEN"]),
    ).toThrow(/BUILD_TOKEN/);
  });

  it("resolves only raw-parser templates against the invocation environment", () => {
    expect(
      resolveComposeBuildArgs(
        {
          A: "one",
          B: "${A:-two}",
          C: "${HOST}",
          SELF: "${SELF:-fallback}",
          CLI_LITERAL: "$HOME",
          ESCAPED: "$$HOME",
        },
        { HOST: "host", SELF: "env-self", HOME: "/private/home" },
        ["B", "C", "SELF", "ESCAPED"],
      ),
    ).toEqual({
      A: "one",
      // Compose uses the invocation environment, not sibling build args.
      B: "two",
      C: "host",
      SELF: "env-self",
      // CLI-normalized/direct values are literal even when they contain `$`.
      CLI_LITERAL: "$HOME",
      // Raw Compose `$$` becomes one literal dollar exactly once.
      ESCAPED: "$HOME",
    });
  });

  it("hands the runtime the service's build directory as the docker context", async () => {
    const { captured } = await run([repoService()]);

    expect(captured).toHaveLength(1);
    const cfg = captured[0].config;
    expect(cfg.buildContextDirectory).toBe("dinohash-service");
    // BOTH, same value: cloud reads `rootDirectory` as its context root, docker reads
    // the explicit field. Dropping either regresses one target.
    expect(cfg.rootDirectory).toBe("dinohash-service");
    // Relative to the context, as compose defines it — not "dinohash-service/Dockerfile".
    expect(cfg.dockerfilePath).toBe("Dockerfile");
  });

  it("resolves the context against the compose file's directory", async () => {
    // Compose semantics: a file in `deploy/docker-compose/` saying `build: ../../api`
    // means the repo-root `api` directory.
    const { captured } = await run([repoService({ build: "../../api" })], undefined, {
      rootDirectory: "deploy/docker-compose",
    });

    expect(captured[0].config.buildContextDirectory).toBe("api");
    expect(captured[0].config.rootDirectory).toBe("api");
  });

  it("keeps the whole repo as the context for `build: .`", async () => {
    // Byte-identical to before the fix: every pre-existing root-compose project has
    // this shape, and "" means the source root on every runtime.
    const { captured } = await run([repoService({ build: "." })]);

    expect(captured[0].config.buildContextDirectory).toBe("");
    expect(captured[0].config.rootDirectory).toBe("");
  });

  it("never narrows the context for an inline catalog build", async () => {
    // Its context IS the materialized root; the per-service subdir rides in the
    // Dockerfile path so a template author's `COPY <service-name>/<file>` resolves.
    const { captured } = await run([
      inlineService("compute", { dockerfile: "FROM alpine\n" }, "svc-inline"),
    ]);

    expect(captured[0].config.buildContextDirectory).toBeUndefined();
    expect(captured[0].config.dockerfilePath).toBe("compute/Dockerfile");
  });

  it("never narrows the context for a monorepo sub-app", async () => {
    // A generated recipe COPYs the workspace root — a narrowed context cannot satisfy
    // it, and the runtime refuses the combination outright.
    const { captured } = await run([
      repoService({
        id: "svc-mono",
        name: "web",
        kind: "monorepo",
        build: null,
        dockerfile: null,
        rootDirectory: "apps/web",
        framework: "nextjs",
        buildCommand: "npm run build",
        startCommand: "npm start",
      }),
    ]);

    expect(captured[0].config.buildContextDirectory).toBeUndefined();
    expect(captured[0].config.rootDirectory).toBe("apps/web");
  });
});

describe("Compose image interpolation lifecycle (#809)", () => {
  it("resolves an authored image expression from the deployment env", () => {
    expect(
      resolveComposeImage(
        "ghcr.io/acme/app:",
        {
          expression: "ghcr.io/acme/app:${MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
        { MY_VERSION: "1.2.3" },
      ),
    ).toBe("ghcr.io/acme/app:1.2.3");
  });

  it("uses a fully-resolved scan value when compose .env supplied the variable", () => {
    expect(
      resolveComposeImage(
        "ghcr.io/acme/app:2.4.0",
        {
          expression: "ghcr.io/acme/app:${MY_VERSION}",
          unresolvedVariables: [],
        },
        {},
      ),
    ).toBe("ghcr.io/acme/app:2.4.0");
  });

  it("fails closed instead of allowing an unresolved empty tag to become latest", () => {
    expect(() =>
      resolveComposeImage(
        "ghcr.io/acme/app:",
        {
          expression: "ghcr.io/acme/app:${MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
        {},
      ),
    ).toThrow(/missing variable: MY_VERSION/);
  });

  it("does not accept a syntactically-valid tag produced by deleting a missing variable", () => {
    expect(() =>
      resolveComposeImage(
        "ghcr.io/acme/app:stable",
        {
          expression: "ghcr.io/acme/app:${CHANNEL}stable",
          unresolvedVariables: ["CHANNEL"],
        },
        {},
      ),
    ).toThrow(/missing variable: CHANNEL/);
  });

  it.each([
    { strictServiceScope: true, targets: ["web", "api"], resolvesWorker: false },
    { strictServiceScope: true, targets: ["web", "worker"], resolvesWorker: true },
    { strictServiceScope: false, targets: ["web", "api"], resolvesWorker: true },
    { strictServiceScope: true, targets: undefined, resolvesWorker: true },
  ])("resolves external images with strict=$strictServiceScope and targets=$targets", async ({
    strictServiceScope, targets, resolvesWorker,
  }) => {
    const { result } = await runCloud([
      ...["web", "api"].map(name => ({
        ...repoService({ id: name, name, build: null }), image: `ghcr.io/acme/${name}:latest`,
      })),
      {
        ...repoService({ id: "worker", name: "worker", build: null }),
        advanced: { imageTemplate: {
          expression: "ghcr.io/acme/worker:${WORKER_VERSION:?set WORKER_VERSION}",
          unresolvedVariables: ["WORKER_VERSION"],
        } },
      },
    ], { strictServiceScope }, { targetServiceIds: targets && new Set(targets) });

    if (resolvesWorker) {
      expect(result.buildFailures.get("worker")).toMatch(/missing variable: WORKER_VERSION/);
    } else {
      expect(result.buildFailures.size).toBe(0);
      expect([...result.imageRefs.keys()]).toEqual(["web", "api"]);
      expect(result.externalCount).toBe(2);
    }
  });

  it("records a missing image variable as a build failure without producing a pull ref", async () => {
    const service = {
      ...repoService({ id: "svc-image", name: "api", build: null, dockerfile: null }),
      image: "",
      advanced: {
        imageTemplate: {
          expression: "ghcr.io/acme/api:${MY_VERSION:?set MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
      },
    };

    const { result } = await run([service]);

    expect(result.imageRefs.has("svc-image")).toBe(false);
    expect(result.buildFailures.get("svc-image")).toMatch(/missing variable: MY_VERSION/);
  });

  it("does not resolve images from Openship's internal build-only variables", async () => {
    const service = {
      ...repoService({ id: "svc-image", name: "api", build: null, dockerfile: null }),
      image: "ghcr.io/acme/api:",
      advanced: {
        imageTemplate: {
          expression: "ghcr.io/acme/api:${CI}",
          unresolvedVariables: ["CI"],
        },
      },
    };

    const { result } = await run([service], undefined, undefined, { CI: "true" }, undefined, {});

    expect(result.imageRefs.has("svc-image")).toBe(false);
    expect(result.buildFailures.get("svc-image")).toMatch(/missing variable: CI/);
  });
});
