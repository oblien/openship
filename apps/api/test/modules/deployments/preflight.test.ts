import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";

const { cloudClient, runCloudPreflight, preflightFn } = vi.hoisted(() => ({
  cloudClient: vi.fn(),
  runCloudPreflight: vi.fn(),
  preflightFn: vi.fn(),
}));

vi.mock("@repo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@repo/db")>();
  return {
    ...actual,
    repos: {},
  };
});

vi.mock("../../../src/lib/controller-helpers", () => ({
  platform: () => ({ target: "desktop" }),
}));

vi.mock("@repo/platform/engine/lib/cloud/client", () => ({
  cloudClient,
}));

vi.mock("@repo/platform/engine/lib/cloud/session", () => ({
  // De-conflation reads this when a cloud preflight comes back null; stub
  // it so the mock surface is complete even on that branch.
  isCloudConnectedForOrg: vi.fn().mockResolvedValue(true),
}));

vi.mock("@repo/platform/engine/lib/cloud-preflight", () => ({
  runCloudPreflight,
}));

// Keep the custom-domain DNS branch (checkCustomDomainSelfHosted) off the network
// and deterministic — a custom host resolves to "no records yet" (a warn on the
// `domain` check), never a cloud requirement. Isolates the cloud-gating assertions.
vi.mock("@repo/platform/engine/lib/dns-resolver", () => ({
  resolveRecords: vi.fn().mockResolvedValue([]),
  lookupAddresses: vi.fn().mockResolvedValue([]),
}));

import { resolveRecords } from "@repo/platform/engine/lib/dns-resolver";
import { runPreflightChecks } from "@repo/platform/engine/modules/deployments/preflight";
import { isCloudConnectedForOrg } from "@repo/platform/engine/lib/cloud/session";

describe("runPreflightChecks", () => {
  beforeEach(() => {
    runCloudPreflight.mockReset();
    cloudClient.mockReset();
    preflightFn.mockReset();
    preflightFn.mockImplementation(async (input: { slug?: string }) => ({
      runtime: { ok: true },
      slug: input.slug
        ? {
            available: input.slug !== "taken-endpoint",
            message:
              input.slug === "taken-endpoint"
                ? '"taken-endpoint.openship.test" is already taken. Choose a different subdomain.'
                : undefined,
          }
        : undefined,
    }));
    cloudClient.mockReturnValue({ preflight: preflightFn } as any);
    runCloudPreflight.mockImplementation(async (_userId: string, input: { slug?: string }) =>
      preflightFn(input),
    );
  });

  describe("Cloud custom domain DNS", () => {
    const snapshot = {
      deployTarget: "cloud", organizationId: "org-1", hasServer: true, port: 3000,
    } as Parameters<typeof runPreflightChecks>[0];
    const ctx = { userId: "user-1", organizationId: "org-1" } as ExecutionContext;
    const customDomain = "app.example.com";

    it.each([{ answers: [] }, { answers: ["old.example.org."] }])("recommends the Oblien edge for CNAME answers $answers", async ({ answers }) => {
      vi.mocked(resolveRecords).mockResolvedValueOnce(answers);
      const result = await runPreflightChecks(snapshot, { ctx, customDomain });
      expect(result.checks.find(check => check.id === "domain")).toMatchObject({
        status: "warn", message: expect.stringContaining("edge.oblien.com"),
      });
    });

    it("accepts a fully qualified Oblien CNAME on a Compose service", async () => {
      vi.mocked(resolveRecords).mockResolvedValueOnce(["Edge.Oblien.Com."]);
      const result = await runPreflightChecks(snapshot, {
        ctx, multiService: true, composeServices: [{
          name: "web", image: "nginx", enabled: true, exposed: true, exposedPort: "80",
          domainType: "custom", customDomain, dependsOn: [], ports: [], volumes: [], environment: {},
        }],
      });
      expect(result.checks.find(check => check.id === "service-domain-web")?.status).toBe("pass");
    });

    it("uses the provider's DNS instructions before the public CNAME fallback", async () => {
      vi.mocked(resolveRecords).mockClear();
      const message = "Add CNAME app.example.com → regional.example.org.";
      preflightFn.mockResolvedValueOnce({ runtime: { ok: true }, customDomain: { verified: false, message } });
      const result = await runPreflightChecks(snapshot, { ctx, customDomain });
      expect(result.checks.find(check => check.id === "domain")).toMatchObject({ status: "warn", message });
      expect(resolveRecords).not.toHaveBeenCalled();
    });
  });

  it("checks Compose service hostname availability before starting a deployment", async () => {
    const result = await runPreflightChecks(
      {
        deployTarget: "cloud",
        organizationId: "org-1",
        framework: "docker-compose",
        hasServer: true,
        port: 8080,
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        multiService: true,
        slug: "appwrite",
        composeServices: [
          {
            name: "gateway",
            image: "caddy:2",
            enabled: true,
            exposed: true,
            exposedPort: "8080",
            domainType: "free",
            domain: "taken-endpoint",
            dependsOn: [],
            ports: [],
          },
        ] as any,
      },
    );
    expect(
      result.checks.find((c) => c.id === "service-domain-gateway"),
    ).toMatchObject({
      status: "fail",
      message: expect.stringContaining("already taken"),
    });
  });

  it.each([
    ["explicit Cloud", { deployTarget: "cloud" }],
    ["implicit desktop Cloud", {}],
    ["legacy managed workspace", { serverId: "vm-1", managedWorkspaceId: "workspace-1" }],
    ["Cloudflare", { deployTarget: "cloudflare" }],
    ["AWS", { deployTarget: "aws" }],
    ["bare server", { deployTarget: "server", runtimeMode: "bare" }],
  ] as const)("rejects replicas on %s before checking quotas or contacting the runtime", async (_, destination) => {
    await expect(runPreflightChecks({
      organizationId: "org-1", framework: "express", hasServer: true, replicas: 2, ...destination,
    } as any, {
      ctx: { userId: "u-1", organizationId: "org-1" } as ExecutionContext,
    })).rejects.toMatchObject({ code: "WORKLOAD_REPLICAS_UNSUPPORTED" });
    expect(runCloudPreflight).not.toHaveBeenCalled();
    expect(preflightFn).not.toHaveBeenCalled();
  });

  it("accepts an inherited Docker server even when the domain uses managed routing", async () => {
    await runPreflightChecks({
      serverId: "server-1", organizationId: "org-1", framework: "express", hasServer: true, replicas: 2,
    } as any, {
      slug: "app", ctx: { userId: "u-1", organizationId: "org-1" } as ExecutionContext,
    });
    expect(preflightFn).toHaveBeenCalledOnce();
  });

  it("rejects a replicated control plane service before deploying the stack", async () => {
    await expect(runPreflightChecks({ deployTarget: "server", runtimeMode: "docker" } as any, {
      multiService: true, appTemplateId: "openship",
      composeServices: [{ name: "api", kind: "compose", image: "app", replicas: 2 }] as any,
    })).rejects.toMatchObject({ code: "WORKLOAD_REPLICAS_UNSUPPORTED" });
  });

  it("rejects multiple instances of a static sub-app before contacting the deployment target", async () => {
    await expect(runPreflightChecks({ deployTarget: "server", runtimeMode: "docker" } as any, {
      multiService: true,
      composeServices: [{ name: "site", kind: "monorepo", framework: "vite", replicas: 2 }] as any,
    })).rejects.toMatchObject({ code: "WORKLOAD_REPLICAS_UNSUPPORTED" });
    expect(runCloudPreflight).not.toHaveBeenCalled();
  });

  it.each(["services", "single"] as const)("uses shared Docker volume support for %s managed-server projects", async mode => {
    const result = await runPreflightChecks({ deployTarget: "cloud", organizationId: "org-1", serviceDeploymentMode: mode,
      buildStrategy: "server", framework: "docker", buildImage: "node:22", hasServer: true, port: 8080 } as any,
    { multiService: true, composeServices: [{ name: "db", image: "postgres:17", ports: ["5432"], exposed: false,
      enabled: true, volumes: ["data:/var/lib/postgresql/data"], dependsOn: [] }] as any });
    expect(result.checks.some(check => check.id === "cloud-storage")).toBe(false);
    expect(result.checks.find(check => check.id === "config")).toMatchObject({ status: "pass" });
  });

  it("recognizes duplicate cache mounts across app-relative and explicit volume syntax", async () => {
    const result = await runPreflightChecks({
      deployTarget: "cloud", organizationId: "org-1", framework: "nextjs", packageManager: "bun",
      buildImage: "node:22", hasServer: true, port: 3000,
      volumes: [".next/cache", "cache:/app/.next/cache/:ro", "data:/app/data"],
    } as any, { multiService: true });
    expect(result.checks.find(check => check.id === "duplicate-mount-0")).toMatchObject({
      status: "warn", message: expect.stringContaining("/app/.next/cache"),
    });
  });

  it("checks free-domain availability for every public endpoint", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "https://github.com/acme/app.git",
        branch: "main",
        buildImage: "node:22",
        installCommand: "npm install",
        buildCommand: "npm run build",
        startCommand: "npm start",
        port: 3000,
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        publicEndpoints: [
          { port: 3000, domain: "taken-endpoint", domainType: "free" },
          { port: 4000, domain: "ok-endpoint", domainType: "free" },
        ],
      },
    );

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(
      expect.arrayContaining([
        // ids are keyed by endpoint index now (collision-safe): endpoint 0
        // = taken-endpoint (port 3000), endpoint 1 = ok-endpoint (port 4000).
        expect.objectContaining({
          id: "endpoint-0-availability",
          status: "fail",
        }),
        expect.objectContaining({
          id: "endpoint-1-availability",
          status: "pass",
        }),
      ]),
    );
    expect(preflightFn.mock.calls.some(([input]) => input && input.slug === "taken-endpoint")).toBe(
      true,
    );
    expect(preflightFn.mock.calls.some(([input]) => input && input.slug === "ok-endpoint")).toBe(
      true,
    );
  });

  it("accepts static path-targeted public endpoints", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "https://github.com/acme/docs.git",
        branch: "main",
        buildImage: "node:22",
        installCommand: "npm install",
        buildCommand: "npm run build",
        startCommand: "",
        port: 3000,
        hasBuild: true,
        hasServer: false,
        deployTarget: "cloud",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        publicEndpoints: [{ targetPath: "/docs", domain: "docs-site", domainType: "free" }],
      },
    );

    expect(result.ok).toBe(true);
    expect(result.checks.some((check) => check.status === "fail")).toBe(false);
  });

  it("does not require framework build fields for compose service deploys", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "",
        localPath: "/srv/my-stack",
        branch: "main",
        framework: "docker-compose",
        buildImage: null,
        installCommand: null,
        buildCommand: null,
        startCommand: null,
        port: 3000,
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        multiService: true,
        composeServices: [
          {
            kind: "compose",
            name: "web",
            build: ".",
            dockerfile: "Dockerfile",
            ports: ["3000:3000"],
            dependsOn: [],
            environment: {},
            volumes: [],
            exposed: false,
          },
        ],
      },
    );

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "config",
          label: "Service configuration",
          status: "pass",
        }),
      ]),
    );
    expect(result.checks.some((check) => check.message?.includes("build image"))).toBe(false);
    expect(result.checks.some((check) => check.message?.includes("install command"))).toBe(false);
    expect(result.checks.some((check) => check.message?.includes("start command"))).toBe(false);
  });

  it("does not require buildpack commands for a single Dockerfile web project", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "",
        branch: "",
        localPath: "/tmp/openship-upload/source",
        framework: "docker",
        buildImage: "ubuntu:22.04",
        installCommand: "",
        buildCommand: "",
        startCommand: "",
        port: 8080,
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
      },
    );

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "config", status: "pass" })]),
    );
    expect(result.checks.some((check) => check.message?.includes("install command"))).toBe(false);
    expect(result.checks.some((check) => check.message?.includes("start command"))).toBe(false);
  });

  it.each(["cloud", "server", "local"])("does not require a Docker image for an explicit bare build on %s", async deployTarget => {
    const result = await runPreflightChecks({
      repoUrl: "", branch: "", localPath: "/tmp/openship-source", framework: "python",
      runtimeMode: "bare", buildImage: "", installCommand: "", buildCommand: "",
      startCommand: "python3 app.py", port: 8080, hasBuild: false, hasServer: true,
      deployTarget, organizationId: "org-1",
    } as any, { buildStrategy: "local" });
    expect(result.checks.find(check => check.id === "config")).toMatchObject({ status: "pass" });
  });

  it("still requires the build image when a static bare release is built in Docker", async () => {
    const result = await runPreflightChecks({
      repoUrl: "", branch: "", localPath: "/tmp/openship-source", framework: "vite",
      runtimeMode: "bare", buildImage: "", installCommand: "npm ci", buildCommand: "npm run build",
      startCommand: "", hasBuild: true, hasServer: false, workload: "static", outputDirectory: "dist",
      serverId: "server-a", deployTarget: "server", organizationId: "org-1",
    } as any, { buildStrategy: "local" });
    expect(result.checks.find(check => check.id === "config")).toMatchObject({
      status: "fail", message: expect.stringContaining("build image"),
    });
  });

  it("still requires a Docker image for a container build", async () => {
    const result = await runPreflightChecks({
      repoUrl: "", branch: "", localPath: "/tmp/openship-source", framework: "python",
      runtimeMode: "docker", buildImage: "", installCommand: "", buildCommand: "",
      startCommand: "python3 app.py", port: 8080, hasBuild: false, hasServer: true,
      deployTarget: "cloud", organizationId: "org-1",
    } as any, { buildStrategy: "local" });
    expect(result.checks.find(check => check.id === "config")).toMatchObject({
      status: "fail", message: expect.stringContaining("build image"),
    });
  });

  it("accepts a source-less single-app release image and its image-owned command", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "",
        branch: "",
        localPath: undefined,
        releaseImageRef: "ghcr.io/acme/app:v1.2.3",
        framework: "node",
        buildImage: "",
        installCommand: "",
        buildCommand: "",
        startCommand: "",
        port: 8080,
        hasBuild: false,
        hasServer: true,
        source: "image",
        build: "prebuilt",
        workload: "web",
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
      },
    );

    const config = result.checks.find((check) => check.id === "config");
    expect(result.ok).toBe(true);
    expect(config).toMatchObject({ status: "pass" });
    expect(config?.message ?? "").not.toMatch(
      /repository URL|local path|branch|build image|install command|start command/,
    );
  });

  it("rejects a project-level release image in the multi-service pipeline", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "",
        branch: "",
        releaseImageRef: "ghcr.io/acme/app:v1.2.3",
        port: 8080,
        hasBuild: false,
        hasServer: true,
        source: "image",
        build: "prebuilt",
        workload: "web",
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        multiService: true,
        composeServices: [],
      },
    );

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "config")).toMatchObject({
      label: "Service configuration",
      status: "fail",
      message: expect.stringContaining("deploys one app"),
    });
  });

  it("still requires a port for a single Dockerfile web project", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "",
        branch: "",
        localPath: "/tmp/openship-upload/source",
        framework: "docker",
        installCommand: "",
        buildCommand: "",
        startCommand: "",
        port: null,
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
      },
    );

    expect(result.ok).toBe(false);
    const config = result.checks.find((check) => check.id === "config");
    expect(config?.message).toContain("port");
    expect(config?.message).not.toContain("install command");
    expect(config?.message).not.toContain("start command");
  });

  it("warns instead of failing on a monorepo sub-app that has never been deployed and has no commands", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "https://github.com/acme/monorepo.git",
        branch: "main",
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        multiService: true,
        composeServices: [
          {
            kind: "monorepo",
            name: "orphaned-app",
            rootDirectory: ".",
            enabled: true,
            everDeployed: false,
          },
        ],
      },
    );

    // "warn" is not "fail" — the deploy proceeds.
    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "config",
          label: "Service configuration",
          status: "warn",
        }),
      ]),
    );
    expect(result.checks.find((c) => c.id === "config")?.message).toContain("orphaned-app");
  });

  it("still hard-fails a monorepo sub-app missing commands when it HAS been deployed before", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "https://github.com/acme/monorepo.git",
        branch: "main",
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        multiService: true,
        composeServices: [
          {
            kind: "monorepo",
            name: "live-app",
            rootDirectory: ".",
            enabled: true,
            everDeployed: true,
          },
        ],
      },
    );

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "config",
          label: "Service configuration",
          status: "fail",
        }),
      ]),
    );
  });

  it("does NOT flag a never-deployed docker sub-app as a dead row (its Dockerfile owns the build, so empty commands are correct)", async () => {
    const result = await runPreflightChecks(
      {
        repoUrl: "https://github.com/acme/monorepo.git",
        branch: "main",
        hasBuild: true,
        hasServer: true,
        deployTarget: "server",
        organizationId: "org-1",
      } as any,
      {
        ctx: { userId: "user-1", organizationId: "org-1" } as any,
        buildStrategy: "local",
        multiService: true,
        composeServices: [
          {
            kind: "monorepo",
            name: "api",
            framework: "docker",
            rootDirectory: "apps/api",
            enabled: true,
            everDeployed: false,
          },
        ],
      },
    );

    // A Dockerfile sub-app is legitimately command-less → pass, not a "dead row"
    // warning and not a hard fail.
    expect(result.ok).toBe(true);
    const config = result.checks.find((c) => c.id === "config");
    expect(config?.status).toBe("pass");
    expect(config?.message ?? "").not.toContain("api");
  });

  // #538-B — the worker workload: a portless long-running container. It needs a
  // run command but NO port and NO route, so preflight must not demand a port (as
  // it does for a web app) nor warn that its start command will be ignored (as it
  // does for a static site).
  describe("worker workload (#538-B)", () => {
    const workerBase = {
      repoUrl: "https://github.com/acme/worker.git",
      branch: "main",
      buildImage: "node:22",
      installCommand: "npm install",
      buildCommand: "npm run build",
      framework: "node",
      hasBuild: true,
      // Frozen triple on the snapshot — a worker is signalled explicitly.
      workload: "worker",
      deployTarget: "server",
      organizationId: "org-1",
    };
    const opts = {
      ctx: { userId: "user-1", organizationId: "org-1" } as any,
      buildStrategy: "local" as const,
      publicEndpoints: [] as any[],
    };

    it("passes with a run command and NO port (a worker publishes nothing)", async () => {
      const result = await runPreflightChecks(
        { ...workerBase, startCommand: "node worker.js" } as any,
        opts,
      );
      const config = result.checks.find((c) => c.id === "config");
      expect(config?.status).toBe("pass");
      // Crucially it did NOT demand a port the way a web app would.
      expect(config?.message ?? "").not.toContain("port");
    });

    it("a buildpack worker with no run command fails for the command, not the port", async () => {
      const result = await runPreflightChecks({ ...workerBase, startCommand: "" } as any, opts);
      const config = result.checks.find((c) => c.id === "config");
      expect(config?.status).toBe("fail");
      expect(config?.message ?? "").toContain("start command");
      expect(config?.message ?? "").not.toContain("port");
    });

    it("does not warn that a worker's start command will be ignored (that's only static)", async () => {
      const result = await runPreflightChecks(
        { ...workerBase, startCommand: "node worker.js" } as any,
        opts,
      );
      const stack = result.checks.find((c) => c.id === "stack");
      expect(stack?.message ?? "").not.toContain("will be ignored");
    });

    it("a web app (no explicit workload) STILL requires a port", async () => {
      const result = await runPreflightChecks(
        {
          ...workerBase,
          workload: undefined,
          hasServer: true,
          startCommand: "node server.js",
          // no port
        } as any,
        opts,
      );
      const config = result.checks.find((c) => c.id === "config");
      expect(config?.status).toBe("fail");
      expect(config?.message ?? "").toContain("port");
    });
  });

  // #427 follow-up — cloud isolation on self-hosted.
  //
  // The old preflight used the coarse `domainType !== "custom"` predicate
  // (endpointsNeedCloud / servicesNeedCloud), so ANY endpoint not explicitly
  // tagged "custom" — including a stale/mislabeled row whose hostname is plainly
  // NOT a cloud (*.opsh.io) host — forced a cloud requirement and 403'd the
  // deploy on the operator's own server, even though create/update had already
  // let it through. Preflight now classifies by HOSTNAME truth
  // (storedPublicEndpointsNeedCloud), exactly like the write gates, so a
  // custom / own-HOST_DOMAIN / null-domainType route stays on the operator's
  // edge and never touches cloud.
  describe("cloud isolation on self-hosted (#427 follow-up)", () => {
    it("does NOT require cloud for a custom-hostname endpoint mislabeled domainType:'free'", async () => {
      const result = await runPreflightChecks(
        {
          repoUrl: "https://github.com/acme/app.git",
          branch: "main",
          buildImage: "node:22",
          installCommand: "npm install",
          buildCommand: "npm run build",
          startCommand: "npm start",
          port: 3000,
          hasBuild: true,
          hasServer: true,
          deployTarget: "server",
          organizationId: "org-1",
        } as any,
        {
          ctx: { userId: "user-1", organizationId: "org-1" } as any,
          buildStrategy: "local",
          slug: "unused-project-slug",
          // A real custom host, but domainType is stale/wrong. Coarse predicate
          // -> cloud-gated (the bug); hostname-aware -> not gated.
          publicEndpoints: [{ port: 3000, customDomain: "app.example.com", domainType: "free" }],
        },
      );

      const runtime = result.checks.find((c) => c.id === "runtime");
      expect(runtime?.status).toBe("pass");
      expect(result.checks.some((c) => (c.code ?? "").startsWith("CLOUD_REQUIRED"))).toBe(false);
      // No cloud contact at all for a self-hosted custom-domain deploy.
      expect(preflightFn.mock.calls.length).toBe(0);
    });

    it("does NOT require cloud for an endpoint with an absent domainType (stale row) on a non-cloud host", async () => {
      const result = await runPreflightChecks(
        {
          repoUrl: "https://github.com/acme/app.git",
          branch: "main",
          buildImage: "node:22",
          installCommand: "npm install",
          buildCommand: "npm run build",
          startCommand: "npm start",
          port: 3000,
          hasBuild: true,
          hasServer: true,
          deployTarget: "server",
          organizationId: "org-1",
        } as any,
        {
          ctx: { userId: "user-1", organizationId: "org-1" } as any,
          buildStrategy: "local",
          publicEndpoints: [{ port: 3000, customDomain: "app.example.com" }],
        },
      );

      const runtime = result.checks.find((c) => c.id === "runtime");
      expect(runtime?.status).toBe("pass");
      expect(result.checks.some((c) => (c.code ?? "").startsWith("CLOUD_REQUIRED"))).toBe(false);
      expect(preflightFn.mock.calls.length).toBe(0);
    });

    it("does NOT require cloud when an exposed compose service uses a custom host mislabeled 'free'", async () => {
      const result = await runPreflightChecks(
        {
          repoUrl: "",
          localPath: "/srv/my-stack",
          branch: "main",
          framework: "docker-compose",
          buildImage: null,
          installCommand: null,
          buildCommand: null,
          startCommand: null,
          port: 3000,
          hasBuild: true,
          hasServer: true,
          deployTarget: "server",
          organizationId: "org-1",
        } as any,
        {
          ctx: { userId: "user-1", organizationId: "org-1" } as any,
          buildStrategy: "local",
          multiService: true,
          composeServices: [
            {
              kind: "compose",
              name: "web",
              build: ".",
              dockerfile: "Dockerfile",
              ports: ["3000:3000"],
              dependsOn: [],
              environment: {},
              volumes: [],
              exposed: true,
              customDomain: "svc.example.com",
              domainType: "free",
            },
          ],
        },
      );

      const runtime = result.checks.find((c) => c.id === "runtime");
      expect(runtime?.status).toBe("pass");
      expect(result.checks.some((c) => (c.code ?? "").startsWith("CLOUD_REQUIRED"))).toBe(false);
      expect(preflightFn.mock.calls.length).toBe(0);
    });

    it("STILL requires cloud (with a real error) for a genuine free *.opsh.io service subdomain when not connected", async () => {
      // The opposite guard: a real free subdomain routes under the actual Cloud
      // domain, so a NOT-connected deploy must fail with a real CLOUD_REQUIRED
      // code — not silently pass. Proves the isolation fixes narrowed the gate,
      // they didn't remove it. Connectivity is owned by the single runtime-row
      // authority (checkCloudRuntime): with no cloud data AND the org owner not
      // connected, that row emits CLOUD_REQUIRED_MANAGED_COMPOSE_DOMAINS.
      preflightFn.mockResolvedValue(null); // SaaS bridge returns no data
      vi.mocked(isCloudConnectedForOrg).mockResolvedValueOnce(false); // genuinely not connected

      const result = await runPreflightChecks(
        {
          repoUrl: "",
          localPath: "/srv/my-stack",
          branch: "main",
          framework: "docker-compose",
          buildImage: null,
          installCommand: null,
          buildCommand: null,
          startCommand: null,
          port: 3000,
          hasBuild: true,
          hasServer: true,
          deployTarget: "server",
          organizationId: "org-1",
        } as any,
        {
          ctx: { userId: "user-1", organizationId: "org-1" } as any,
          buildStrategy: "local",
          multiService: true,
          composeServices: [
            {
              kind: "compose",
              name: "web",
              build: ".",
              dockerfile: "Dockerfile",
              ports: ["3000:3000"],
              dependsOn: [],
              environment: {},
              volumes: [],
              exposed: true,
              domain: "my-web-app",
              domainType: "free",
            },
          ],
        },
      );

      expect(result.ok).toBe(false);
      expect(result.checks.some((c) => c.code === "CLOUD_REQUIRED_MANAGED_COMPOSE_DOMAINS")).toBe(
        true,
      );
    });

    it("does NOT false-fail a CONNECTED org's compose deploy on a service that inherits the default *.opsh.io subdomain", async () => {
      // The reported bug: an exposed service with NO explicit `domain` inherits
      // the synthesized `<project>-<service>.opsh.io` subdomain. The gate that
      // decides whether to consult Cloud used to read the raw (empty) domain and
      // answer "no Cloud needed" — never fetching preflight — while the
      // per-service check synthesized the same hostname and hard-failed
      // CLOUD_REQUIRED_MANAGED_COMPOSE_DOMAINS. With the gate and check on one
      // hostname truth, a connected org fetches preflight (runtime ok) and passes.
      const result = await runPreflightChecks(
        {
          repoUrl: "",
          localPath: "/srv/my-stack",
          branch: "main",
          framework: "docker-compose",
          buildImage: null,
          installCommand: null,
          buildCommand: null,
          startCommand: null,
          port: 3000,
          hasBuild: true,
          hasServer: true,
          deployTarget: "server",
          organizationId: "org-1",
        } as any,
        {
          ctx: { userId: "user-1", organizationId: "org-1" } as any,
          buildStrategy: "local",
          multiService: true,
          composeServices: [
            {
              kind: "compose",
              name: "api",
              build: ".",
              dockerfile: "Dockerfile",
              ports: ["3000:3000"],
              dependsOn: [],
              environment: {},
              volumes: [],
              exposed: true,
              // no `domain` / `customDomain` → default synthesized subdomain
            },
          ],
        },
      );

      expect(result.ok).toBe(true);
      expect(result.checks.some((c) => (c.code ?? "").startsWith("CLOUD_REQUIRED"))).toBe(false);
      const runtime = result.checks.find((c) => c.id === "runtime");
      expect(runtime?.status).toBe("pass");
      // The gate must actually consult Cloud for a synthesized *.opsh.io service.
      expect(preflightFn.mock.calls.length).toBeGreaterThan(0);
    });
  });
});

// The application seams moved with the shared engine.
vi.mock("@repo/platform/engine/lib/platform-config", () => ({
  platform: () => ({ target: "desktop", runtime: { name: "docker" } }),
}));

vi.mock("@repo/platform/engine/lib/resource-access", () => ({
  platform: () => ({ target: "desktop" }),
}));
