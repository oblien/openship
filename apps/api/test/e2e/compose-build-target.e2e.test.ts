import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BuildLogger, DockerRuntime } from "@repo/adapters";
import { repos } from "@repo/db";
import { blockingComposeFields, parseComposeFile } from "@repo/platform/engine/lib/compose-parser";
import { buildConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";
import { buildComposeImages } from "@repo/platform/engine/modules/deployments/compose/build.service";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";
import { seedDeployment, seedOrg, seedProject } from "../helpers/seed";

describeDockerE2E("Compose Dockerfile targets", () => {
  it("builds each service's stage and reports a missing stage as a failed service", async () => {
    await requireDocker();
    const runtime = await DockerRuntime.create({ transport: "socket" });
    const directory = await mkdtemp(join(tmpdir(), "openship-compose-target-"));
    const refs = new Set<string>();
    try {
      await writeFile(join(directory, "Dockerfile"), [
        "FROM scratch AS api", "LABEL stage=api",
        "FROM scratch AS web", "LABEL stage=web",
      ].join("\n"));
      const parsed = parseComposeFile(`services:
  api: {build: {context: ., target: api}}
  web: {build: {context: ., target: web}}
  default: {build: .}
  typo: {build: {context: ., target: missing}}
`);
      expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
      const { organizationId } = await seedOrg();
      const project = await seedProject(organizationId, {
        slug: `target-${crypto.randomUUID().slice(0, 8)}`,
        framework: "docker-compose", runtimeMode: "docker", localPath: directory,
      });
      await repos.service.syncFromCompose(project.id, parsed.services, { composeAuthoritative: true });
      const services = await repos.service.listByProject(project.id);
      const dep = await seedDeployment(project, { status: "building" });
      const logs: string[] = [];
      const result = await buildComposeImages({
        project, dep, runtime, buildSessionId: dep.id,
        snapshot: { ...buildConfigSnapshot(project), localPath: directory },
        logger: new BuildLogger((entry) => logs.push(entry.message)),
        composeInterpolationEnv: {}, buildEnvVars: {},
        buildResources: { cpuCores: 0, diskMb: 0, memoryMb: 0 },
      });
      for (const ref of result.imageRefs.values()) refs.add(ref);
      const typo = services.find((service) => service.name === "typo")!;
      expect([...result.buildFailures.keys()], logs.join("\n")).toEqual([typo.id]);
      expect(result.buildFailures.get(typo.id)).toMatch(/missing/i);
      expect(result.imageRefs.has(typo.id)).toBe(false);
      for (const service of services.filter((service) => service.id !== typo.id)) {
        const image = await runtime.docker.getImage(result.imageRefs.get(service.id)!).inspect();
        expect(image.Config.Labels?.stage).toBe(service.name === "api" ? "api" : "web");
      }
    } finally {
      try {
        await Promise.all([...refs].map((ref) => runtime.docker.getImage(ref).remove()));
      } finally {
        await runtime.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
