import { updateHostingRoutes } from "@repo/platform/engine/modules/projects/hosting-routes";
import { afterEach, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import type { AwsReleaseRequest } from "@repo/adapters/compute";
import { encrypt } from "@repo/platform/engine/lib/encryption";
import { seedOrg } from "../../helpers/seed";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { ensureProject } from "@repo/platform/engine/modules/projects/project-crud.service";
import { createProjectInspectionOperations } from "@repo/platform/engine/modules/projects/project-inspection.operations";
import { requestBuildAccess } from "@repo/platform/engine/modules/deployments/build.service";
import { getServiceEnvironment } from "@repo/platform/engine/modules/services/service-environment-state";
import { parseComposeFile } from "@repo/platform/engine/lib/compose-parser";
import {
  changeProjectDelivery,
  projectDeliveryTopology,
} from "@repo/platform/engine/modules/projects/project-delivery";
import {
  disableProject,
  enableProject,
} from "@repo/platform/engine/modules/projects/project-runtime.service";

const aws = vi.hoisted(() => ({
  scan: vi.fn(),
  run: vi.fn(),
  setEnabled: vi.fn(),
  updateRoutes: vi.fn(),
  inspect: vi.fn(),
  dns: vi.fn(),
  domains: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/dns/hosting-domain-dns", async (original) => ({
  ...(await original<object>()),
  validateHostingDnsRoute: vi.fn(),
  hostingDns: aws.dns,
}));
vi.mock("@repo/platform/engine/modules/credentials/cloud-account", async (original) => ({
  ...(await original<object>()),
  resolveCloudAccount: vi.fn(async () => ({
    capabilities: {
      provider: "aws",
      releases: () => aws.run,
      composeDelivery: aws,
      delivery: {},
      hostingDomains: aws.domains,
    },
    record: { publicFields: { administratorAccess: "on" } },
  })),
}));
vi.mock("@repo/platform/engine/modules/deployments/prepare.service", async (original) => ({
  ...(await original<object>()),
  resolveProjectInfo: aws.scan,
}));
vi.mock("@repo/platform/engine/modules/git/provider", async (original) => ({
  ...(await original<object>()),
  projectRepository: () => ({
    latestCommit: async () => ({ sha: "a".repeat(40), message: "fixture" }),
  }),
}));
afterEach(() => vi.clearAllMocks());

it.each(["private", "shared", "dedicated", "resumed draft"])(
  "deploys Compose through the managed queue with %s routing",
  async (mode) => {
    const isPublic = mode !== "private";
    const dedicated = mode === "dedicated" || mode === "resumed draft";
    const route = { hostname: "app.example.org", dnsCredentialId: "dns-qa" };
    const { organizationId, userId } = await seedOrg();
    const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
    const credentialId = "aws-" + organizationId;
    await db.insert(schema.credential).values({
      id: credentialId,
      organizationId,
      provider: "aws-compute",
      name: "QA",
      secretsEnc: "fixture",
    });
    const services = parseComposeFile(
      [
        "services:",
        "  app:",
        ...(isPublic
          ? [
              "    build:",
              "      context: ./app",
              "      args:",
              "        RELEASE:",
              "        SERVICE_BUILD:",
              "        SERVICE_RUNTIME:",
              "    ports: ['8080:8000']",
            ]
          : ["    image: busybox:1.37", "    command: ['sleep','600']"]),
        "    depends_on: [db]",
        "    environment:",
        "      PGHOST: db",
        "      REQUIRED: ${RUNTIME:?missing}",
        ...(dedicated ? ["  web:", "    image: nginx:alpine", "    ports: ['8081:80']"] : []),
        "  db:",
        "    image: postgres:16",
        "    volumes: [data:/var/lib/postgresql/data]",
        "volumes:",
        "  data:",
      ].join("\n"),
    ).services.map((s) => ({ ...s, exposed: isPublic && s.name !== "db" }));
    aws.scan.mockResolvedValue({ services, framework: "docker" });
    const awsRelease = {
      credentialId,
      region: "us-east-1",
      kind: "compose" as const,
      compose: {
        confirmed: true,
        services: {
          app: { target: "fargate" as const, ...(isPublic && { path: "/", port: 8000 }),
            ...(dedicated && { hostnames: [route.hostname] }) },
          ...(dedicated && { web: { target: "fargate" as const, path: "/", port: 80 } }),
          db: { target: "postgres" as const },
        },
      },
    };
    let draftId: string | undefined;
    if (mode === "resumed draft") {
      const draft = await ensureProject({
        name: "compose-qa", framework: "docker", projectType: "services",
        gitOwner: "acme", gitRepo: "stack", gitProvider: "github", gitBranch: "main",
        publicEndpoints: [], services: services.map(service => ({ ...service, exposed: false })),
        awsRelease: { ...awsRelease, compose: { confirmed: true, services: {
          app: { target: "fargate" }, web: { target: "fargate" }, db: { target: "postgres" },
        } } },
      }, organizationId, ctx);
      draftId = draft.project_id;
      const inspection = createProjectInspectionOperations(vi.fn());
      const info = await inspection.getInfo!(ctx, draftId);
      expect(info.project).toMatchObject({
        id: draftId, deployTarget: "aws", activeDeploymentId: null, latestDeploymentId: null,
        latestDeploymentStatus: null, projectType: "services", serviceCount: 3,
      });
      expect(aws.run).not.toHaveBeenCalled();
    }
    const { project_id } = await ensureProject(
      {
        projectId: draftId,
        expectDraft: !!draftId,
        name: "compose-qa",
        awsRelease,
        framework: "docker",
        projectType: "services",
        services,
        ...(isPublic && {
          gitOwner: "acme",
          gitRepo: "stack",
          gitProvider: "github",
          gitBranch: "main",
        }),
        publicEndpoints: [],
      },
      organizationId,
      ctx,
    );
    if (draftId) {
      expect(project_id).toBe(draftId);
      expect((await repos.project.findById(project_id))?.awsRelease?.compose).toEqual(awsRelease.compose);
    }
    const app = (await repos.service.listByProject(project_id)).find((row) => row.name === "app")!;
    for (const phase of ["build", "runtime"] as const) {
      await repos.project.setEnvVar({
        projectId: project_id,
        serviceId: app.id,
        key: "SERVICE_" + phase.toUpperCase(),
        phase,
        value: encrypt("only-" + phase),
        environment: "production",
        isSecret: true,
      });
    }
    const url = isPublic ? "https://qa.cloudfront.net" : "";
    aws.domains.mockResolvedValue({
      domain: "qa.cloudfront.net",
      aliases: [route.hostname],
      pending: false,
      revision: "v1",
    });
    aws.run.mockImplementation(async (request: AwsReleaseRequest) => {
      return await request.publish(async (initial) => {
        expect(initial?.hostnames).toEqual(isPublic ? [route.hostname] : undefined);
        return {
          url,
          private: !isPublic,
          revision: "v1",
          resource: "cluster",
          images: { app: "pinned" },
        };
      });
    });
    const { deployment_id } = await requestBuildAccess(ctx, {
      projectId: project_id,
      deployTarget: "aws",
      branch: "main",
      serviceDeploymentMode: "services",
      services,
      publicEndpoints: [],
      ...(isPublic && { hostingDomains: [route] }),
      envVars: { RELEASE: "compiler", RUNTIME: "server" },
      envPhases: { RELEASE: "build", RUNTIME: "runtime" },
    });
    await vi.waitFor(
      async () => {
        const current = await repos.deployment.findById(deployment_id);
        expect(current?.status, current?.errorMessage ?? "").toBe("ready");
        expect(current?.url).toBe(dedicated ? url : isPublic ? "https://" + route.hostname : null);
        expect(current?.meta).toMatchObject({ awsPublication: { images: { app: "pinned" } } });
      },
      { timeout: 15000 },
    );
    if (draftId) {
      const info = await createProjectInspectionOperations(vi.fn()).getInfo!(ctx, draftId);
      expect(info.project.latestDeploymentId).toBe(deployment_id);
      await expect(ensureProject({
        projectId: draftId, name: "compose-qa", expectDraft: true, awsRelease,
        services, gitOwner: "acme", gitRepo: "stack", gitBranch: "stale-branch",
      }, organizationId, ctx)).rejects.toThrow("no longer a draft");
      expect((await repos.project.findById(draftId))?.gitBranch).toBe("main");
    }
    if (isPublic) {
      expect(aws.domains).toHaveBeenCalledWith(project_id, "qa.cloudfront.net", undefined);
      expect(aws.dns).toHaveBeenCalledWith(
        organizationId,
        project_id,
        expect.objectContaining({ domain: "qa.cloudfront.net" }),
        route.hostname,
        true,
        false,
        route.dnsCredentialId,
        undefined,
      );
    } else {
      expect(aws.domains).not.toHaveBeenCalled();
      expect(aws.dns).not.toHaveBeenCalled();
    }
    const request: AwsReleaseRequest = aws.run.mock.calls[0]![0];
    expect(request.compose?.services.map((s) => s.name)).toEqual(dedicated ? ["db", "app", "web"] : ["db", "app"]);
    if (dedicated) expect(request.compose?.services[1]?.hostnames).toEqual([route.hostname]);
    expect(request.composeEnv?.app).toMatchObject({ RUNTIME: "server", PGHOST: "db" });
    expect(request.composeEnv?.app).not.toHaveProperty("RELEASE");
    expect(request.composeEnv?.app).toMatchObject({
      REQUIRED: "server",
      SERVICE_RUNTIME: "only-runtime",
    });
    expect(request.composeEnv?.app).not.toHaveProperty("SERVICE_BUILD");
    const savedEnv = await getServiceEnvironment(ctx, project_id, app.id, { inspectRuntime: true });
    expect(savedEnv).toMatchObject({ status: "unchecked", requiresDeployment: true });
    expect(savedEnv.variables).toContainEqual(expect.objectContaining({
      key: "SERVICE_RUNTIME", source: "service", isSecret: true,
    }));
    expect(JSON.stringify(savedEnv)).not.toContain("only-runtime");
    if (isPublic)
      expect(request.compose?.services[1]?.buildArgs).toEqual({
        RELEASE: "compiler",
        SERVICE_BUILD: "only-build",
      });
    const topology = { nodes: [], routes: [], warnings: [] };
    aws.inspect.mockResolvedValue({ topology, aliases: [], domain: "", pending: false });
    expect(await projectDeliveryTopology(organizationId, project_id)).toEqual(topology);
    expect(aws.inspect).toHaveBeenCalledWith({
      project: project_id,
      url,
      kind: "compose",
      resource: "cluster",
      revision: "v1",
    });
    const project = (await repos.project.findById(project_id))!;
    const active = (await repos.deployment.findById(deployment_id))!;
    for (const mismatch of [
      { id: "stale" },
      { projectId: "other" },
      { organizationId: "foreign" },
    ]) {
      await expect(
        changeProjectDelivery(project, { ...active, ...mismatch }, false),
      ).rejects.toMatchObject({
        code: "HOSTING_RELEASE_MISMATCH",
      });
    }
    expect(aws.setEnabled).not.toHaveBeenCalled();
    aws.setEnabled.mockResolvedValue({ pending: false });
    await disableProject(project_id, organizationId);
    await enableProject(project_id, organizationId);
    expect(aws.setEnabled.mock.calls.map((call) => call[1])).toEqual([false, true]);
  },
);

it("rejects mismatched service imports before provisioning or saving an AWS project", async () => {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const services = parseComposeFile("services:\n  worker:\n    image: busybox:1.37").services;
  await expect(
    ensureProject(
      {
        name: "invalid-compose",
        projectType: "services",
        framework: "docker",
        services,
        awsRelease: {
          credentialId: "missing",
          region: "us-east-1",
          kind: "compose",
          compose: {
            confirmed: true,
            services: { unknown: { target: "fargate" } },
          },
        },
      },
      organizationId,
      ctx,
    ),
  ).rejects.toThrow("destination for worker");
  expect(aws.run).not.toHaveBeenCalled();
});

it("publishes an existing private stack, edits the port and path, then withdraws public access", async () => {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const credentialId = "aws-" + organizationId;
  await db.insert(schema.credential).values({
    id: credentialId, organizationId, provider: "aws-compute", name: "QA", secretsEnc: "fixture",
  });
  const source = parseComposeFile([
    "services:", "  web:", "    image: nginx:alpine", "    ports: ['8080:80']",
    "  api:", "    image: traefik/whoami", "    ports: ['8081:80']",
  ].join("\n")).services;
  const inspection = createProjectInspectionOperations(vi.fn());
  let projectId: string | undefined;
  let previous: { name: string; path: string; port: number }[] | undefined;
  let sequence = 0;
  for (const routes of [
    [],
    [{ name: "web", path: "/", port: 80 }],
    [{ name: "api", path: "/v2", port: 8001 }, { name: "web", path: "/", port: 9090 }],
    [{ name: "api", path: "/v3", port: 8001 }, { name: "web", path: "/", port: 9090 }],
    [],
  ]) {
    const services = source.map(row => {
      const route = routes.find(item => item.name === row.name);
      return { ...row, exposed: !!route, exposedPort: route ? String(route.port) : undefined };
    });
    const choices = Object.fromEntries(services.map(row => {
      const route = routes.find(item => item.name === row.name);
      return [row.name, { target: "fargate" as const, path: route?.path, port: route?.port }];
    }));
    const saved = await ensureProject({
      projectId, name: "routing-qa", framework: "docker", projectType: "services",
      services, publicEndpoints: [],
      awsRelease: { credentialId, region: "us-east-1", kind: "compose", compose: { confirmed: true, services: choices } },
    }, organizationId, ctx);
    if (projectId) {
      expect(saved.project_id).toBe(projectId);
      const before = await inspection.getInfo!(ctx, projectId);
      expect(before.project).toMatchObject({ activeAwsRoutes: previous });
    }
    projectId = saved.project_id;
    const url = routes.length ? "https://qa.cloudfront.net" : "";
    aws.run.mockImplementationOnce((request: AwsReleaseRequest) => request.publish(async () => {
      expect(request.releaseComposeDns).toBeTypeOf("function");
      for (const service of request.compose!.services)
        expect(service.path).toBe(choices[service.name].path);
      return { url, private: !url, revision: "v" + (++sequence), resource: "cluster" };
    }));
    const { deployment_id } = await requestBuildAccess(ctx, {
      projectId, deployTarget: "aws", serviceDeploymentMode: "services", services, publicEndpoints: [],
    });
    await vi.waitFor(async () => {
      const release = await repos.deployment.findById(deployment_id);
      expect(release?.status, release?.errorMessage ?? "").toBe("ready");
      expect(release?.url).toBe(url || null);
    }, { timeout: 15000 });
    const after = await inspection.getInfo!(ctx, projectId);
    expect(after.project).toMatchObject({ activeAwsRoutes: routes });
    expect(after.project.providerUrl ?? "").toBe(url);
    previous = routes;
  }
  const id = projectId!;
  const ready = (await repos.project.findById(id))!;
  const deploymentId = ready.activeDeploymentId!;
  const destination = ready.awsRelease!;
  const compose = destination.compose!;
  // A pending scale change must survive the route update without being applied.
  await repos.project.update(id, { awsRelease: { ...destination, compose: {
    ...compose, services: { ...compose.services, web: { ...compose.services.web!, replicas: 3 } },
  } } });
  const web = { name: "web", path: "/", port: 80 };
  const api = { name: "api", path: "/api", port: 8000 };
  const input = { deploymentId, live: [], saved: [], routes: [web], confirmPublicAccessChange: true };
  const selected = (await repos.project.findById(id))!.awsRelease!;
  await repos.project.update(id, { awsRelease: { ...selected, region: "us-west-2" } });
  await expect(updateHostingRoutes(ctx, id, input)).rejects.toMatchObject({
    code: "HOSTING_RELEASE_MISMATCH",
  });
  await repos.project.update(id, { awsRelease: selected });
  const foreign = await seedOrg();
  await expect(updateHostingRoutes(buildBackgroundContext({ ...foreign, role: "owner" }), id, input)).rejects.toThrow();
  await expect(updateHostingRoutes(ctx, id, { ...input, deploymentId: "old" })).rejects.toThrow(/active/);
  await expect(updateHostingRoutes(ctx, id, { ...input, confirmPublicAccessChange: false })).rejects.toThrow(/Confirm/);
  await expect(updateHostingRoutes(ctx, id, { ...input, routes: [api] })).rejects.toThrow(/root path/);
  await expect(updateHostingRoutes(ctx, id, { ...input, routes: [web, web] })).rejects.toThrow(/once/);
  expect(aws.updateRoutes).not.toHaveBeenCalled();

  const wait = async () => vi.waitFor(async () => {
    const project = await repos.project.findById(id);
    expect(project?.lifecycleOperation?.status).not.toBe("running");
    return project!;
  }, { timeout: 5000 });
  aws.updateRoutes.mockRejectedValueOnce(new Error("AWS stack busy"));
  expect(await updateHostingRoutes(ctx, id, input)).toEqual({ queued: true });
  expect((await wait()).lifecycleOperation).toMatchObject({ status: "failed", kind: "routing" });
  expect((await inspection.getInfo!(ctx, id)).project).toMatchObject({ activeAwsRoutes: [] });
  let live: typeof web[] = [];
  for (const routes of [[web], [api, web], [{ ...api, path: "/v2" }, web], []]) {
    const url = routes.length ? "https://qa.cloudfront.net" : "";
    aws.updateRoutes.mockResolvedValueOnce({ url });
    await updateHostingRoutes(ctx, id, { ...input, live, saved: live, routes, distributionRevision: "etag" });
    const done = await wait();
    expect(done.lifecycleOperation).toBeNull();
    const info = (await inspection.getInfo!(ctx, id)).project;
    expect(info).toMatchObject({ activeDeploymentId: deploymentId, activeAwsRoutes: routes });
    expect(info.providerUrl ?? "").toBe(url);
    expect(done.awsRelease?.compose?.services.web?.path).toBe(routes.length ? "/" : undefined);
    expect(done.awsRelease?.compose?.services.web?.replicas).toBe(3);
    const row = await repos.service.findByName(id, "web");
    expect(row).toMatchObject({ exposed: !!routes.length, exposedPort: routes.length ? "80" : null });
    const current = await repos.deployment.findById(deploymentId);
    expect(current?.meta).toMatchObject({ awsPublication: { revision: "v5", resource: "cluster", url } });
    expect(current?.meta).not.toMatchObject({ awsRelease: { compose: { services: { web: { replicas: 3 } } } } });
    if (routes.length) await expect(updateHostingRoutes(ctx, id, input)).rejects.toThrow(/changed/);
    live = routes;
  }
  expect(aws.run).toHaveBeenCalledTimes(5);
  expect(aws.updateRoutes).toHaveBeenCalledTimes(5);
}, 60000);
