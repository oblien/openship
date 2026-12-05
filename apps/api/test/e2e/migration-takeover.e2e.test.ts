/**
 * Desktop/control plane → SSH → Docker Compose → edge takeover, with real
 * databases, containers, certificates and HTTP requests. The target owns its
 * own nested Docker daemon, so this never takes over the developer's host.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import ssh2 from "ssh2";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { repos } from "@repo/db";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { migrationRoutes } from "../../src/modules/migration/migration.routes";
import { handleApiError } from "../../src/middleware/error-handler";
import type { ExecutionContext } from "@repo/platform";
import { DockerRuntime, initPlatform, type CommandExecutor } from "@repo/adapters";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";
import { seedOrg } from "../helpers/seed";
import { availablePort, sshReady } from "../helpers/migration-host";
import { sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { discoverServerStack } from "@repo/platform/engine/modules/migration/docker-inspect.service";
import {
  migrationOrchestrator,
  type StartMigrationInput,
} from "@repo/platform/engine/modules/migration/migration.orchestrator";
import { revealServiceEnvVars } from "@repo/platform/engine/modules/services/service.service";
import { applyProjectEdgeRoutes } from "@repo/platform/engine/modules/domains/project-edge.service";
import { removeDomain } from "@repo/platform/engine/modules/domains/domain.service";
import { ENV_MASK } from "@repo/platform/engine/lib/secret-env";
import { pinnedEdgeImage } from "@repo/platform/engine/lib/edge-image";

const run = promisify(execFile);
const fixture = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/migration-target");
const SECRET = "literal ${UNCHANGED} $value 'quoted'\nsecond=line";
const names = [
  "shop.migration.test",
  "www.migration.test",
  "api.migration.test",
  "outside.migration.test",
  "paths.migration.test",
];
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  read: () => Promise<T | null | undefined>,
  timeout = 180_000,
): Promise<T> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(300);
  }
  throw new Error("Timed out waiting for the migration target");
}

describeDockerE2E("Compose migration through a remote SSH server", () => {
  let ctx: ExecutionContext;
  let executor: CommandExecutor;
  let serverId: string;
  let temp: string;
  let targetId: string;
  let input: StartMigrationInput;
  let adoptedProjectId: string;
  const http = new Hono().onError(handleApiError).route("/api/migration", migrationRoutes);
  let ownerToken: string;
  const identity = ssh2.utils.generateKeyPairSync("ed25519");
  const hosts: { containerId: string; serverId?: string }[] = [];
  const image = `openship-migration-test-target:${process.pid}`;
  let builtEdgeImage: string | undefined;

  async function createHost(name: string) {
    const port = await availablePort();
    const containerId = (
      await run("docker", ["create", "--privileged", "-p", `127.0.0.1:${port}:22`, image])
    ).stdout.trim();
    const host: (typeof hosts)[number] = { containerId };
    hosts.push(host);
    await run("docker", [
      "cp",
      join(temp, "identity.pub"),
      `${containerId}:/root/.ssh/authorized_keys`,
    ]);
    await run("docker", ["start", containerId]);
    await waitFor(async () =>
      (
        await run("docker", ["exec", containerId, "cat", "/var/run/sshd.pid"], {
          timeout: 10_000,
        }).catch(() => null)
      )?.stdout.trim(),
    );
    await waitFor(async () => ((await sshReady(port)) ? true : null), 60_000);
    const server = await repos.server.create({
      organizationId: ctx.organizationId,
      name,
      isLocal: false,
      sshHost: "127.0.0.1",
      sshPort: port,
      sshUser: "root",
      sshAuthMethod: "key",
      sshPrivateKey: identity.private,
    });
    host.serverId = server.id;
    return { containerId, serverId: server.id };
  }

  function requestCopy(
    serviceNames: string[],
    newName: string,
    targetServerId = serverId,
    transferMode?: "stream",
  ) {
    return http.request("/api/migration/project", {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        projectId: adoptedProjectId,
        targetServerId,
        intent: "copy",
        transferMode,
        serviceNames,
        newName,
      }),
    });
  }

  async function copyService(
    name: string,
    newName: string,
    targetServerId = serverId,
    transferMode?: "stream",
  ) {
    const response = await requestCopy([name], newName, targetServerId, transferMode);
    const result = (await response.json()) as { migrationId?: string; error?: string };
    expect(response.status, JSON.stringify(result)).toBe(200);
    return finished(result.migrationId!);
  }

  beforeAll(async () => {
    await requireDocker();
    temp = await mkdtemp(join(tmpdir(), "openship-migration-test-"));
    await initPlatform({ target: "desktop", bare: { workDir: join(temp, "workloads") } });
    await writeFile(join(temp, "identity.pub"), identity.public + "\n");
    await run("docker", ["build", "-q", "-t", image, fixture], {
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    ctx = (await seedOrg()) as ExecutionContext;
    const pat = mintPatToken();
    await repos.personalAccessToken.create({
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      name: "Migration fixture",
      tokenPrefix: pat.tokenPrefix,
      tokenHash: pat.tokenHash,
      readOnly: false,
      scoped: false,
      expiresAt: null,
    });
    ownerToken = pat.token;
    const source = await createHost("Isolated migration source");
    targetId = source.containerId;
    serverId = source.serverId;
    executor = await sshManager.acquire(serverId);
    // Build the real edge once on the fixture daemon and load it into its
    // nested daemon. This preserves the runtime test while reusing Docker's
    // layer cache across runs instead of downloading certbot on every retry.
    const runtime = await DockerRuntime.create({ transport: "socket" });
    const edgeImage = pinnedEdgeImage();
    try {
      const existed = await runtime.docker
        .getImage(edgeImage)
        .inspect()
        .then(
          () => true,
          (error) => {
            if (error.statusCode === 404) return false;
            throw error;
          },
        );
      const stream = await runtime.docker.buildImage(
        {
          context: join(fixture, "../../../../.."),
          src: [
            "apps/edge/Dockerfile",
            "apps/edge/nginx.conf",
            "packages/adapters/src/infra/lua",
            "apps/api/assets/geoip/GeoLite2-Country.mmdb",
          ],
        },
        { dockerfile: "apps/edge/Dockerfile", t: edgeImage },
      );
      await new Promise<void>((resolve, reject) =>
        runtime.docker.modem.followProgress(
          stream,
          (error) => (error ? reject(error) : resolve()),
          (event: { stream?: string }) => {
            if (event.stream?.trim()) console.log(`[migration-test:edge] ${event.stream.trim()}`);
          },
        ),
      );
      if (!existed) builtEdgeImage = edgeImage;
      const archive = join(temp, "edge.tar");
      await run("docker", ["save", "-o", archive, edgeImage], { timeout: 120_000 });
      await run("docker", ["cp", archive, `${targetId}:/tmp/edge.tar`], { timeout: 120_000 });
      await run("docker", ["exec", targetId, "docker", "load", "-i", "/tmp/edge.tar"], {
        timeout: 120_000,
      });
      await run("docker", ["exec", targetId, "rm", "/tmp/edge.tar"]);
    } finally {
      await runtime.dispose();
    }
    console.log("[migration-test] SSH target ready; creating the source Compose stack");
    await executor.mkdir("/opt/migration-fixture");
    await executor.exec(
      `openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=${names[0]} -addext 'subjectAltName=${names.map((name) => `DNS:${name}`).join(",")}' -keyout /opt/migration-fixture/key.pem -out /opt/migration-fixture/cert.pem 2>/dev/null`,
    );
    await executor.writeFile(
      "/opt/migration-fixture/tls.yml",
      "tls:\n  certificates:\n    - certFile: /certs/cert.pem\n      keyFile: /certs/key.pem\n",
    );
    const app = (
      name: string,
      rule: string,
      hostname: string,
      extraRouters: Record<string, string> = {},
    ) => ({
      image: "traefik/whoami:v1.11.0",
      hostname,
      command: ["--port=3000"],
      // Compose expands dollar expressions even in JSON. Escape them so the
      // SOURCE container really contains the literal value we will migrate.
      environment: { API_TOKEN: SECRET.replace(/\$/g, () => "$$"), APP_NAME: name },
      ...(name === "web" ? { volumes: ["fixture-data:/data"] } : {}),
      labels: {
        "traefik.enable": "true",
        "traefik.docker.network": "migration_source",
        [`traefik.http.services.${name}.loadbalancer.server.port`]: "3000",
        [`traefik.http.routers.${name}.rule`]: rule,
        [`traefik.http.routers.${name}.tls`]: "true",
        [`traefik.http.routers.${name}.service`]: name,
        ...extraRouters,
      },
      networks: ["source"],
    });
    const compose = {
      services: {
        proxy: {
          image: "traefik:v3.3",
          container_name: "migration-source-proxy",
          ports: ["80:80", "443:443"],
          command: [
            "--providers.docker=true",
            "--providers.docker.exposedbydefault=false",
            "--providers.file.filename=/certs/tls.yml",
            "--entrypoints.web.address=:80",
            "--entrypoints.websecure.address=:443",
          ],
          volumes: [
            "/var/run/docker.sock:/var/run/docker.sock:ro",
            "/opt/migration-fixture:/certs:ro",
          ],
          networks: ["source"],
        },
        web: app(
          "web",
          "Host(`shop.migration.test`) || Host(`www.migration.test`)",
          "original-frontend",
        ),
        api: app(
          "api",
          "Host(`api.migration.test`) || (Host(`shop.migration.test`) && PathPrefix(`/api`))",
          "original-backend",
          {
            "traefik.http.routers.api-paths.rule":
              "Host(`paths.migration.test`) && (PathPrefix(`/v3/`) || Path(`/mcp`))",
            "traefik.http.routers.api-paths.tls": "true",
            "traefik.http.routers.api-paths.service": "api",
          },
        ),
        outside: app("outside", "Host(`outside.migration.test`)", "unselected-outside"),
      },
      networks: { source: { name: "migration_source" } },
      volumes: { "fixture-data": {} },
    };
    await executor.writeFile("/opt/migration-fixture/compose.json", JSON.stringify(compose));
    console.log("[migration-test] Starting Traefik and three private services");
    await executor.exec(
      "docker compose -p migration-source -f /opt/migration-fixture/compose.json up -d",
      { timeout: 180_000 },
    );
    await executor.exec(
      "docker run --rm -v migration-source_fixture-data:/data alpine:3.21 sh -c 'echo source-data > /data/sentinel'",
      { timeout: 120_000 },
    );
    await waitFor(async () => ((await ask(names[0])).includes("original-frontend") ? true : null));
    const stack = await discoverServerStack(serverId, ctx.organizationId);
    console.log(
      "[migration-test] Discovery finished; checking route ownership and service identity",
    );
    expect(stack.proxy).toMatchObject({
      kind: "traefik",
      container: "migration-source-proxy",
      ours: false,
    });
    const chosen = stack.services.filter(
      (service) => service.name === "web" || service.name === "api",
    );
    expect(chosen).toHaveLength(2);
    const web = chosen.find((service) => service.name === "web")!;
    const api = chosen.find((service) => service.name === "api")!;
    expect(web.env.API_TOKEN).toBe(SECRET);
    expect(api.env.API_TOKEN).toBe(SECRET);
    expect(web.existingRoute?.flatMap((route) => route.domains).sort()).toEqual(
      [names[0], names[1]].sort(),
    );
    expect(api.existingRoute).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ containerPort: 3000, path: "/api", domains: [names[0]] }),
        expect.objectContaining({ containerPort: 3000, path: "/", domains: [names[2]] }),
        expect.objectContaining({ containerPort: 3000, path: "/v3/", domains: [names[4]] }),
        expect.objectContaining({
          containerPort: 3000,
          path: "/mcp",
          exact: true,
          domains: [names[4]],
        }),
      ]),
    );
    input = {
      organizationId: ctx.organizationId,
      sourceServerId: serverId,
      targetServerId: serverId,
      projectName: "Migrated shop",
      serviceNames: chosen.map((service) => service.name),
      serviceContainerIds: chosen.map((service) => service.containerId!),
      killOriginals: true,
      serviceRenames: { [web.containerId!]: "frontend", [api.containerId!]: "backend" },
      serviceEnv: { [web.containerId!]: { API_TOKEN: ENV_MASK, APP_NAME: "edited-in-wizard" } },
      routesByServiceName: Object.fromEntries(
        chosen.map((service) => [
          service.containerId!,
          service.existingRoute!.flatMap((route) =>
            route.domains.map((hostname) => ({
              domainType: "custom" as const,
              customDomain: hostname,
              exposedPort: String(route.containerPort),
              targetPath: route.path,
              exact: route.exact,
            })),
          ),
        ]),
      ),
    };
  }, 600_000);

  async function ask(hostname: string, path = "/") {
    return executor
      .exec(
        `curl --silent --show-error --insecure --max-time 10 --resolve ${hostname}:443:127.0.0.1 https://${hostname}${path}`,
      )
      .catch(() => "");
  }

  async function pending(id: string) {
    let lastLog = 0;
    return waitFor(async () => {
      const run = await repos.dockerMigrationRun.findById(id);
      if (run?.status === "rolled_back" || run?.status === "failed")
        throw new Error(`${run.errorMessage}\n${run.logs}`);
      if (Date.now() - lastLog > 20_000) {
        console.log(
          `[migration-test] ${run?.status}: ${run?.logs?.split("\n").slice(-3).join("\n") ?? ""}`,
        );
        lastLog = Date.now();
      }
      return migrationOrchestrator.getPendingPrompt(id);
    }, 300_000);
  }

  async function finished(id: string) {
    return waitFor(async () => {
      const run = await repos.dockerMigrationRun.findById(id);
      return run &&
        run.executionFinishedAt &&
        ["succeeded", "rolled_back", "failed"].includes(run.status)
        ? run
        : null;
    }, 300_000);
  }

  it("reviews an omitted catch-all before creating a project or changing source containers", async () => {
    const { migrationId } = await migrationOrchestrator.begin(ctx, {
      ...input,
      routesByServiceName: Object.fromEntries(
        Object.entries(input.routesByServiceName!).map(([id, routes]) => [
          id,
          (Array.isArray(routes) ? routes : [routes]).filter(
            (route) => route.customDomain !== names[0] || route.targetPath !== "/",
          ),
        ]),
      ),
    });
    const prompt = await pending(migrationId);
    expect(prompt.details?.hostnames).toEqual([names[0]]);
    expect((await repos.dockerMigrationRun.findById(migrationId))?.projectId).toBeNull();
    expect(
      await migrationOrchestrator.respondToPrompt(
        migrationId,
        ctx.organizationId,
        prompt.promptId,
        "cancel",
      ),
    ).toBe(true);
    const result = await finished(migrationId);
    expect(result.status).toBe("rolled_back");
    expect(result.projectId).toBeNull();
    expect(await ask(names[0])).toContain("original-frontend");
    for (const id of input.serviceContainerIds!)
      expect(await executor.exec(`docker inspect --format '{{.State.Running}}' ${id}`)).toContain(
        "true",
      );
  });

  it("cancels takeover without deleting the original routes or any source container", async () => {
    const { migrationId } = await migrationOrchestrator.begin(ctx, input);
    const prompt = await pending(migrationId);
    expect(prompt.details?.sites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectServices: expect.arrayContaining(["Migrated shop / frontend"]),
        }),
      ]),
    );
    expect(await ask(names[0])).toContain("original-frontend");
    expect(
      await migrationOrchestrator.respondToPrompt(
        migrationId,
        ctx.organizationId,
        prompt.promptId,
        "cancel",
      ),
    ).toBe(true);
    const result = await finished(migrationId);
    expect(result.status, result.errorMessage ?? undefined).toBe("rolled_back");
    if (result.projectId)
      await waitFor(async () => {
        const project = await repos.project.findById(result.projectId!);
        return !project || project.deletedAt ? true : null;
      });
    expect(await ask(names[0])).toContain("original-frontend");
    expect(await ask(names[0], "/api/orders")).toContain("original-backend");
    expect(await ask(names[3])).toContain("unselected-outside");
    for (const id of input.serviceContainerIds!)
      expect(await executor.exec(`docker inspect --format '{{.State.Running}}' ${id}`)).toContain(
        "true",
      );
  });

  it("adopts owned routes, exact environments and certificates before finishing, and keeps them consistent on retry and deletion", async () => {
    const { migrationId } = await migrationOrchestrator.begin(ctx, input);
    const prompt = await pending(migrationId);
    expect(
      await migrationOrchestrator.respondToPrompt(
        migrationId,
        ctx.organizationId,
        prompt.promptId,
        "migrate",
      ),
    ).toBe(true);
    const result = await finished(migrationId);
    expect(result.status, `${result.errorMessage}\n${result.logs}`).toBe("succeeded");
    expect(result.errorMessage).toBeNull();
    adoptedProjectId = result.projectId!;
    const services = await repos.service.listByProject(result.projectId!);
    const frontend = services.find((service) => service.name === "frontend")!;
    const backend = services.find((service) => service.name === "backend")!;
    expect(await revealServiceEnvVars(ctx, result.projectId!, frontend.id, "production")).toEqual({
      API_TOKEN: SECRET,
      APP_NAME: "edited-in-wizard",
    });
    expect(
      (await revealServiceEnvVars(ctx, result.projectId!, backend.id, "production")).API_TOKEN,
    ).toBe(SECRET);
    const domains = await repos.domain.listByProject(result.projectId!);
    expect(domains.map((domain) => domain.hostname).sort()).toEqual(
      [...names.slice(0, 3), names[4]].sort(),
    );
    for (const domain of domains)
      expect(domain).toMatchObject({
        verified: true,
        sslStatus: "active",
        serviceId:
          domain.hostname === names[4]
            ? null
            : domain.hostname === names[2]
              ? backend.id
              : frontend.id,
      });
    for (const id of input.serviceContainerIds!)
      expect(await executor.exec(`docker inspect --format '{{.State.Running}}' ${id}`)).toContain(
        "true",
      );
    expect(await ask(names[0])).toContain("original-frontend");
    expect(await ask(names[1])).toContain("original-frontend");
    expect(await ask(names[0], "/api/orders")).toContain("original-backend");
    expect(await ask(names[2])).toContain("original-backend");
    expect(await ask(names[3])).toContain("unselected-outside");
    expect(await ask(names[4], "/v3/items")).toContain("original-backend");
    expect(await ask(names[4], "/mcp")).toContain("original-backend");
    for (const path of ["/", "/private", "/mcp/child"])
      expect(
        await executor.exec(
          `curl --silent --insecure --output /dev/null --write-out '%{http_code}' --resolve ${names[4]}:443:127.0.0.1 https://${names[4]}${path}`,
        ),
      ).toBe("404");
    expect(await applyProjectEdgeRoutes(ctx, result.projectId!, { onLog: () => {} })).toEqual([]);
    expect(await ask(names[0], "/api/orders")).toContain("original-backend");
    expect(await ask(names[4], "/v3/items")).toContain("original-backend");
    await removeDomain(ctx, domains.find((domain) => domain.hostname === names[0])!.id);
    expect(await applyProjectEdgeRoutes(ctx, result.projectId!, { onLog: () => {} })).toEqual([]);
    expect(await ask(names[0])).not.toContain("original-frontend");
    expect(await ask(names[1])).toContain("original-frontend");
    expect((await repos.service.findById(frontend.id))?.exposed).toBe(true);
    await removeDomain(ctx, domains.find((domain) => domain.hostname === names[1])!.id);
    expect(await applyProjectEdgeRoutes(ctx, result.projectId!, { onLog: () => {} })).toEqual([]);
    expect(await ask(names[1])).not.toContain("original-frontend");
    expect((await repos.service.findById(frontend.id))?.exposed).toBe(false);
    expect(await ask(names[2])).toContain("original-backend");
    expect(await ask(names[3])).toContain("unselected-outside");
  });

  it("rejects an explicit empty or blank service list before starting a copy", async () => {
    for (const names of [[], [" "], ["frontend", ""]]) {
      expect((await requestCopy(names, "Invalid scope")).status).toBe(400);
    }
  });

  it("checks the entire explicit scope before copying any services", async () => {
    const response = await requestCopy(
      [...Array<string>(100).fill("frontend"), "missing-service"],
      "Invalid scope",
    );
    const body = (await response.json()) as { migrationId: string };
    expect(response.status).toBe(200);
    const result = await finished(body.migrationId);
    expect(result.errorMessage).toContain("missing-service");
    expect(result.recovery?.createdProjectId).toBeFalsy();
    expect(await ask(names[2])).toContain("original-backend");
  });

  it("refuses an external storage writer before creating a copy or stopping the original", async () => {
    const originalId = input.serviceContainerIds![input.serviceNames.indexOf("web")]!;
    const before = await executor.exec(
      `docker inspect --format '{{.State.StartedAt}}' ${originalId}`,
    );
    await executor.exec(
      "docker run -d --name copy-external-writer -v migration-source_fixture-data:/data alpine:3.21 sleep 300",
    );
    try {
      const result = await copyService("frontend", "Refused shared data copy");
      expect(result.status).toBe("rolled_back");
      expect(result.errorMessage).toContain("outside this project");
      expect(result.recovery?.createdProjectId).toBeFalsy();
      expect(
        await executor.exec(`docker inspect --format '{{.State.StartedAt}}' ${originalId}`),
      ).toBe(before);
      expect(await ask(names[2])).toContain("original-backend");
    } finally {
      await executor.exec("docker rm -f copy-external-writer");
    }
  });

  it("duplicates a stateful service on the same server into independent storage without moving domains", async () => {
    const domainsBefore = (await repos.domain.listByProject(adoptedProjectId))
      .map((domain) => domain.hostname)
      .sort();
    const originalProject = await repos.project.findById(adoptedProjectId);
    const result = await copyService("frontend", "Independent frontend copy");
    expect(result.status, `${result.errorMessage}\n${result.logs}`).toBe("succeeded");
    expect(result.projectId).not.toBe(adoptedProjectId);
    const rows = await repos.service.listByProject(result.projectId!);
    expect(rows.map((row) => row.name)).toEqual(["frontend"]);
    expect(await repos.domain.listByProject(result.projectId!)).toEqual([]);
    const copiedVolume = rows[0]!.volumes![0]!.split(":")[0]!;
    expect(copiedVolume).not.toBe("migration-source_fixture-data");
    expect(copiedVolume).toMatch(/^[a-zA-Z0-9_.-]+$/);
    expect(
      await executor.exec(
        `docker run --rm -v ${copiedVolume}:/data alpine:3.21 cat /data/sentinel`,
      ),
    ).toContain("source-data");
    await executor.exec(
      `docker run --rm -v ${copiedVolume}:/data alpine:3.21 sh -c 'echo changed-copy > /data/sentinel'`,
    );
    expect(
      await executor.exec(
        "docker run --rm -v migration-source_fixture-data:/data alpine:3.21 cat /data/sentinel",
      ),
    ).toContain("source-data");
    expect(
      (await repos.domain.listByProject(adoptedProjectId)).map((domain) => domain.hostname).sort(),
    ).toEqual(domainsBefore);
    expect((await repos.project.findById(adoptedProjectId))?.activeDeploymentId).toBe(
      originalProject?.activeDeploymentId,
    );
    expect(await ask(names[2])).toContain("original-backend");
    for (const id of input.serviceContainerIds!)
      expect(await executor.exec(`docker inspect --format '{{.State.Running}}' ${id}`)).toContain(
        "true",
      );
  });

  it("duplicates a stateless service without restarting its original container", async () => {
    const source = await repos.service.listByProject(adoptedProjectId);
    const backend = source.find((row) => row.name === "backend")!;
    const containerId = input.serviceContainerIds![input.serviceNames.indexOf("api")]!;
    const before = await executor.exec(
      `docker inspect --format '{{.State.StartedAt}}' ${containerId}`,
    );
    const result = await copyService(backend.name, "Independent API copy");
    expect(result.status, `${result.errorMessage}\n${result.logs}`).toBe("succeeded");
    expect(
      await executor.exec(`docker inspect --format '{{.State.StartedAt}}' ${containerId}`),
    ).toBe(before);
    expect(await ask(names[2])).toContain("original-backend");
    expect((await repos.service.listByProject(result.projectId!)).map((row) => row.name)).toEqual([
      "backend",
    ]);
  });

  it("copies a stateful service to another server and serves requests from the copy", async () => {
    const target = await createHost("Isolated copy destination");
    await run("docker", ["cp", join(temp, "edge.tar"), `${target.containerId}:/tmp/edge.tar`]);
    await run("docker", ["exec", target.containerId, "docker", "load", "-i", "/tmp/edge.tar"]);
    // Both isolated hosts register loopback SSH endpoints with the control plane.
    // They cannot SSH into each other; exercise the same explicit relay choice as the dialog.
    const result = await copyService("frontend", "Remote frontend copy", target.serverId, "stream");
    expect(result.status, `${result.errorMessage}\n${result.logs}`).toBe("succeeded");
    const copy = await repos.project.findById(result.projectId!);
    expect(copy?.serverId).toBe(target.serverId);
    expect(copy?.id).not.toBe(adoptedProjectId);
    expect(await repos.domain.listByProject(copy!.id)).toEqual([]);
    const services = await repos.service.listByProject(copy!.id);
    expect(services.map((service) => service.name)).toEqual(["frontend"]);
    const targets = await repos.serviceDeployment.listByDeployment(copy!.activeDeploymentId!);
    const container = targets.find((row) => row.serviceId === services[0]!.id)?.containerId;
    expect(container).toMatch(/^[a-f0-9]+$/);
    const remote = await sshManager.acquire(target.serverId);
    expect(
      await remote.exec(
        `docker run --rm --network container:${container} alpine:3.21 wget -qO- http://127.0.0.1:3000`,
      ),
    ).toContain("Hostname:");
    const volume = services[0]!.volumes![0]!.split(":")[0]!;
    expect(volume).toMatch(/^[a-zA-Z0-9_.-]+$/);
    expect(
      await remote.exec(
        `docker run --rm -v ${volume}:/data alpine:3.21 sh -c 'cat /data/sentinel && echo remote-change > /data/sentinel'`,
      ),
    ).toContain("source-data");
    expect(
      await executor.exec(
        "docker run --rm -v migration-source_fixture-data:/data alpine:3.21 cat /data/sentinel",
      ),
    ).toContain("source-data");
    expect(await ask(names[2])).toContain("original-backend");
  }, 420_000);

  afterAll(async () => {
    for (const host of hosts) if (host.serverId) await sshManager.invalidate(host.serverId);
    if (targetId) {
      const logs = await run("docker", ["logs", "--tail", "12", targetId]).catch(() => null);
      if (logs) console.log(`[migration-test] SSH target log:\n${logs.stdout}${logs.stderr}`);
    }
    for (const host of hosts)
      await run("docker", ["rm", "-f", "-v", host.containerId]).catch(() => {});
    await run("docker", ["image", "rm", image]).catch(() => {});
    if (builtEdgeImage) await run("docker", ["image", "rm", builtEdgeImage]).catch(() => {});
    if (temp) await rm(temp, { recursive: true, force: true });
  });
});
