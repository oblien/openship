import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { BuildLogger, DockerRuntime } from "@repo/adapters";
import { repos } from "@repo/db";
import { blockingComposeFields, parseComposeFile } from "@repo/platform/engine/lib/compose-parser";
import { buildConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";
import { routeProjectChanges } from "@repo/platform/engine/modules/deployments/service-changes";
import { buildComposeImages } from "@repo/platform/engine/modules/deployments/compose/build.service";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";
import { seedDeployment, seedOrg, seedProject } from "../helpers/seed";

describeDockerE2E("Compose Dockerfile targets", () => {
  async function stack(yaml: string) {
    await requireDocker();
    const runtime = await DockerRuntime.create({ transport: "socket" });
    const directory = await mkdtemp(join(tmpdir(), "openship-compose-target-"));
    const refs = new Set<string>();
    onTestFinished(async () => {
      try {
        // Docker prunes shared parent layers when it removes each stage.
        // Match the deployment image collector and remove one tag at a time.
        for (const ref of refs) await runtime.removeImage(ref);
      } finally {
        await runtime.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    });
    const parsed = parseComposeFile(yaml);
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
    const { organizationId } = await seedOrg();
    const project = await seedProject(organizationId, {
      slug: `target-${crypto.randomUUID().slice(0, 8)}`,
      framework: "docker-compose", runtimeMode: "docker", localPath: directory,
    });
    await repos.service.syncFromCompose(project.id, parsed.services, { composeAuthoritative: true });
    const services = await repos.service.listByProject(project.id);
    const logs: string[] = [];
    const build = async (targetServiceIds?: Set<string>) => {
      const dep = await seedDeployment(project, { status: "building" });
      const result = await buildComposeImages({
        project, dep, runtime, buildSessionId: dep.id, targetServiceIds,
        snapshot: { ...buildConfigSnapshot(project), localPath: directory },
        logger: new BuildLogger((entry) => logs.push(entry.message)),
        composeInterpolationEnv: {}, buildEnvVars: {},
        buildResources: { cpuCores: 0, diskMb: 0, memoryMb: 0 },
      });
      for (const ref of result.imageRefs.values()) refs.add(ref);
      await repos.deployment.updateStatus(dep.id, result.buildFailures.size ? "failed" : "ready");
      return result;
    };
    return { project, directory, services, build, runtime, logs };
  }

  it("builds only web when the API shares its context but consumes different files", async () => {
    const { project, directory, services, build, runtime, logs } = await stack(`services:
  web: {build: {context: ., dockerfile: Dockerfile.web}}
  api: {build: {context: ., dockerfile: Dockerfile.api}}
`);
    await writeFile(join(directory, "index.html"), "web");
    await writeFile(join(directory, "Dockerfile.web"), "FROM scratch\nCOPY index.html /index.html");
    // If this service accidentally enters the build queue it fails the test.
    await writeFile(join(directory, "Dockerfile.api"), "FROM scratch\nCOPY missing-api.js /api.js");
    const web = services.find((service) => service.name === "web")!;
    const route = await routeProjectChanges(project, services, {
      async file(path) {
        const content = await readFile(join(directory, path), "utf8");
        return { content, size: content.length, sha: "b".repeat(40) };
      },
    }, "a".repeat(40), "b".repeat(40), ["index.html"]);
    if (route.mode !== "services") throw new Error("Expected a scoped update");
    const result = await build(new Set(route.serviceIds));
    expect(result.buildFailures.size, logs.join("\n")).toBe(0);
    expect([...result.builtImageRefs.keys()]).toEqual([web.id]);
    expect((await runtime.docker.getImage(result.imageRefs.get(web.id)!).inspect()).Id).toBeTruthy();
  });

  it("builds each service's stage and reports a missing stage as a failed service", async () => {
    const { project, directory, services, build, runtime, logs } = await stack(`services:
  api: {build: {context: ., target: api}}
  web: {build: {context: ., target: web}}
  default: {build: .}
  isolated: {build: {context: ., dockerfile: Dockerfile.isolated, target: api}}
  typo: {build: {context: ., target: missing}}
  unset: {build: {context: ., target: "api\${MISSING_STAGE}"}}
`);
    await writeFile(join(directory, "Dockerfile"), [
      "FROM scratch AS api", "LABEL stage=api",
      "FROM scratch AS web", "LABEL stage=web",
    ].join("\n"));
    // Classic Docker tries the unrelated first stage. A dependency-aware build
    // can build api without the deliberately absent COPY source.
    await writeFile(join(directory, "Dockerfile.isolated"), [
      "FROM scratch AS unrelated", "COPY does-not-exist /never",
      "FROM scratch AS api", "LABEL stage=api",
    ].join("\n"));
    const result = await build();
    const typo = services.find((service) => service.name === "typo")!;
    const unset = services.find((service) => service.name === "unset")!;
    expect(new Set(result.buildFailures.keys()), logs.join("\n")).toEqual(new Set([typo.id, unset.id]));
    expect(result.buildFailures.get(unset.id)).toMatch(/build\.target/);
    expect(result.imageRefs.has(unset.id)).toBe(false);
    expect(result.buildFailures.get(typo.id)).toMatch(/missing/i);
    expect(result.imageRefs.has(typo.id)).toBe(false);
    for (const service of services.filter((service) => !result.buildFailures.has(service.id))) {
      const image = await runtime.docker.getImage(result.imageRefs.get(service.id)!).inspect();
      expect(image.Config.Labels?.stage).toBe(service.name === "api" || service.name === "isolated" ? "api" : "web");
    }
    const api = services.find((service) => service.name === "api")!;
    await repos.service.syncFromCompose(project.id, [
      { name: "api", build: ".", advanced: { buildTarget: null } },
    ], { removeMissing: false });
    const rebuilt = await build(new Set([api.id]));
    expect(rebuilt.buildFailures.size, logs.join("\n")).toBe(0);
    const image = await runtime.docker.getImage(rebuilt.imageRefs.get(api.id)!).inspect();
    expect(image.Config.Labels?.stage).toBe("web");
  });
});
