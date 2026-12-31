import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import { DockerRuntime, NoopInfraProvider, SwarmRuntime } from "@repo/adapters";
import type { ExecutionContext } from "@repo/platform";
import { seedOrg, seedProject, seedDeployment, setActive } from "./seed";

/** Use the two real DinD nodes. Substitute only host location and route registration. */
export async function exerciseSwarmMigration(
  socket: string,
  options: ConstructorParameters<typeof SwarmRuntime>[0],
  digest: string,
  read: (ref: string, runtime: SwarmRuntime) => Promise<string>,
) {
  const location = await import("@repo/platform/engine/lib/deployment-runtime");
  const clusters = await import("@repo/platform/engine/lib/cluster-deployment-target");
  const config = await import("@repo/platform/engine/lib/platform-config");
  const org = await seedOrg();
  const { organizationId, userId } = org;
  const ctx: ExecutionContext = {
    ...org,
    role: "owner",
    membershipId: randomUUID(),
    sessionId: randomUUID(),
    sessionKind: "cookie",
    traceId: randomUUID(),
    clientIp: null,
    userAgent: null,
    user: { id: userId, name: "Owner", email: userId + "@example.test", emailVerified: true },
  };
  const serverId = randomUUID();
  await db
    .insert(schema.servers)
    .values({ id: serverId, organizationId, name: "Manager", sshHost: "manager.test" });
  const cluster = await repos.computeCluster.connectSwarm(organizationId, {
    name: "Existing Swarm",
    requestId: randomUUID(),
    inputHash: randomUUID(),
    clusterUid: options.clusterUid,
    manager: {
      serverId,
      name: "Manager",
      address: "manager.test",
      privateIp: "",
      nodeName: options.managerNodeId,
      role: "server",
      hostIdentity: randomUUID(),
      interfaceName: null,
      installed: false,
      ready: true,
      steps: [],
      logs: [],
    },
  });
  const runtimeId = (await repos.clusterRuntime.get(organizationId, cluster.id))!.id;
  const project = await seedProject(organizationId, {
    name: "Existing app",
    slug: "docker-move",
    framework: "docker",
    gitProvider: "local",
    hasServer: true,
    hasBuild: true,
    serverId,
    runtimeMode: "docker",
    port: 8080,
    startCommand: "",
    routeStrategy: "container-ip",
  });
  const hostname = "docker-move.test";
  await db.insert(schema.domain).values({
    id: randomUUID(),
    projectId: project.id,
    hostname,
    isPrimary: true,
    domainType: "custom",
    targetPort: 8080,
    verified: true,
    status: "active",
    externalIngress: true,
  });
  const builder = () => DockerRuntime.create({ transport: "socket", dockerSocketPath: socket });
  const previous = await builder();
  const routing = new NoopInfraProvider();
  const route = vi.spyOn(routing, "registerRoute");
  const base = {
    target: "selfhosted" as const,
    localHost: false,
    runtime: previous,
    routing,
    ssl: routing,
    system: null,
    executor: null,
  };
  const localImage = "openship-move:current";
  await previous.pullImage(digest);
  await previous.docker.getImage(digest).tag({ repo: "openship-move", tag: "current" });
  const releaseId = randomUUID();
  const labels = { "openship.project": project.id, "openship.deployment": releaseId };
  const source = await previous.docker.createContainer({ Image: localImage, Labels: labels });
  await source.start();
  const release = await seedDeployment(project, {
    id: releaseId,
    containerId: source.id,
    imageRef: localImage,
    meta: {
      serverId,
      deployTarget: "server",
      runtimeMode: "docker",
      workload: "web",
      hasServer: true,
    },
  });
  await setActive(project.id, release.id);
  const swarm = (workload = options.config) =>
    new SwarmRuntime({ ...options, projectId: project.id, runtimeId, config: workload, builder });
  const hostPortTarget = {
    targetKey: ("host:" + "a".repeat(64)) as `host:${string}`,
    legacyTargetKeys: [],
    stable: true,
  };
  const platform = vi.spyOn(config, "platform").mockReturnValue(base);
  const clusterLocation = vi
    .spyOn(clusters, "resolveClusterDeploymentPlatform")
    .mockImplementation(async (snapshot, orgId) => {
      expect(orgId).toBe(organizationId);
      expect(snapshot.clusterRuntimeId).toBe(runtimeId);
      const runtime = swarm(snapshot.clusterConfig);
      return {
        serverId,
        hostPortTarget,
        effectiveTarget: "cluster",
        runtimeMode: "docker",
        usesManagedRouting: true,
        platform: { ...base, runtime },
      };
    });
  const dockerLocation = vi
    .spyOn(location, "resolveDeploymentRuntime")
    .mockImplementation(async (dep) => {
      const cluster = !!(dep.meta as { clusterId?: string })?.clusterId;
      return {
        runtime: cluster ? swarm() : await builder(),
        routing,
        effectiveTarget: cluster ? "cluster" : "server",
        serverId,
        hostPortTarget,
        executor: null,
        localHost: false,
      };
    });
  const check = swarm();
  try {
    const { createProjectClusterOperations } =
      await import("@repo/platform/engine/modules/projects/project-cluster.operations");
    const operations = createProjectClusterOperations(vi.fn());
    const review = await operations.getClusterWorkload(ctx, project.id);
    expect(review.canMigrateToSwarm).toBe(true);
    const { deploymentId } = await operations.scaleClusterWorkload(ctx, project.id, {
      expectedUpdatedAt: review.updatedAt,
      expectedDeploymentId: release.id,
      replicas: 2,
      migration: {
        clusterId: cluster.id,
        imageRepository: options.config.imageRepository,
        acknowledgeDowntime: true,
        stateless: true,
      },
    });
    const ready = async (id: string) => {
      const result = await vi.waitFor(
        async () => {
          const row = await repos.deployment.findById(id);
          expect(row?.status).toMatch(/ready|failed|cancelled|action_required/);
          if (row?.status === "ready")
            expect(
              (await repos.deployment.findBuildSessionByDeploymentId(id))?.finishedAt,
            ).toBeTruthy();
          return row!;
        },
        { timeout: 90_000, interval: 300 },
      );
      expect(result.status, result.errorMessage ?? "").toBe("ready");
      return result;
    };
    const result = await ready(deploymentId);
    expect(result.imageRef).toMatch(/@sha256:/);
    expect(result.meta).not.toHaveProperty("dockerMigration");
    expect(await repos.project.findById(project.id)).toMatchObject({
      activeDeploymentId: deploymentId,
      clusterId: cluster.id,
      serverId: null,
      clusterConfig: { replicas: 2 },
    });
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ domain: hostname }));
    expect((await check.status(result.containerId!)).ready).toBe(2);
    expect(await read(result.containerId!, check)).toBe("source-built-release");
    await vi.waitFor(
      async () => {
        await expect(source.inspect()).rejects.toMatchObject({ statusCode: 404 });
      },
      { timeout: 15_000 },
    );
    // The next release must use the regular Scale path, with no migration intent.
    const current = await operations.getClusterWorkload(ctx, project.id);
    expect(current.activeReplicas).toBe(2);
    expect(current.canMigrateToSwarm).toBeFalsy();
    const scaled = await operations.scaleClusterWorkload(ctx, project.id, {
      expectedUpdatedAt: current.updatedAt,
      expectedDeploymentId: result.id,
      replicas: 1,
    });
    const down = await ready(scaled.deploymentId);
    expect(down.imageRef).toBe(result.imageRef);
    expect((await check.status(down.containerId!)).ready).toBe(1);
    expect(await read(down.containerId!, check)).toBe("source-built-release");
    await check.destroy(down.containerId!);
    await check.cleanupProject(project.id);
  } finally {
    platform.mockRestore();
    clusterLocation.mockRestore();
    dockerLocation.mockRestore();
    await check.dispose();
    await previous.dispose();
  }
}
