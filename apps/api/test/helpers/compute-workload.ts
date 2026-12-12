import { expect } from "vitest";
import { BuildLogger, DockerRuntime } from "@repo/adapters";
import { repos, type Project } from "@repo/db";
import { withDeploymentRuntime } from "@repo/platform/engine/lib/deployment-runtime";
import { resolveRuntimeResources } from "@repo/platform/engine/lib/resources";
import { deployComposeServices } from "@repo/platform/engine/modules/deployments/compose/deploy.service";
import { seedDeployment } from "./seed";

const image = "busybox:latest";

/** The test SSH server forwards the Docker socket. Seed its fixture image on that daemon. */
export async function prepareComputeWorkloadImage() {
  const runtime = await DockerRuntime.create();
  try {
    await runtime.pullImage(image);
  } finally {
    await runtime.dispose();
  }
}

/** Exercise the normal Compose activation path on the server selected by its persisted deployment snapshot. */
export async function verifyComputeWorkload(project: Project, serverId: string) {
  await repos.service.syncFromCompose(
    project.id,
    [
      {
        name: "web",
        image,
        commandArgv: [
          "sh",
          "-c",
          "mkdir -p /www && echo connected > /www/index.html && exec httpd -f -p 8000 -h /www",
        ],
      },
      { name: "consumer", image, dependsOn: ["web"], commandArgv: ["sleep", "3600"] },
    ],
    { composeAuthoritative: true },
  );
  const services = await repos.service.listByProject(project.id);
  const dep = await seedDeployment(project, {
    status: "deploying",
    imageRef: "compose",
    meta: { deployTarget: "server", runtimeMode: "docker", serverId },
  });
  await withDeploymentRuntime(dep, async (runtime, selected) => {
    expect(selected).toBe(serverId);
    if (!(runtime instanceof DockerRuntime))
      throw new Error("Expected the destination Docker runtime");
    try {
      await runtime.pullImage(image);
      const deployed = await deployComposeServices(
        project,
        dep,
        runtime,
        new BuildLogger(() => {}),
        {
          executor: null,
          localHost: false,
          resources: resolveRuntimeResources(null, { isCloud: false }),
          preparedLocalImages: new Map(services.map((service) => [service.id, image])),
        },
      );
      expect(deployed.status, JSON.stringify(deployed)).toBe("ready");
      const entries = await repos.service.listByDeployment(dep.id);
      const consumer = entries.find((service) => service.serviceName === "consumer");
      const shell = await runtime.inContainerExecutor(consumer!.containerId!);
      expect((await shell.exec("wget -qO- http://web:8000/")).trim()).toBe("connected");
    } finally {
      for (const id of await runtime.listProjectContainerIds(project.id)) await runtime.destroy(id);
      await runtime.removeNetwork(project.slug);
    }
  });
}
