import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BareRuntime } from "@repo/adapters";
import {
  resolveDeploymentRuntime,
  resolveDeploymentRuntimeForRead,
  resolveTargetPlatform,
} from "../src/engine/lib/deployment-runtime";

vi.hoisted(() => { vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID()); });

vi.mock("../src/engine/lib/platform-config", async (original) => ({
  ...await original<typeof import("../src/engine/lib/platform-config")>(),
  platform: () => ({ target: "selfhosted", runtime: { name: "docker" } }),
}));

const site = {
  organizationId: "org-a",
  meta: { deployTarget: "local", runtimeMode: "bare", workload: "static", staticServeOutputDir: "" },
};
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "native-site-"));
  vi.stubEnv("OPENSHIP_NATIVE", "true");
  vi.stubEnv("OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION", "true");
  vi.stubEnv("OPENSHIP_DATA_DIR", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("reopens the instance-owned static release for reads and cleanup after a Docker build", async () => {
  const release = join(root, "workloads", "static", "releases", "dep_site");
  await mkdir(release, { recursive: true });
  for (const resolve of [resolveDeploymentRuntime, resolveDeploymentRuntimeForRead]) {
    const { runtime } = await resolve(site);
    try {
      expect(runtime).toBeInstanceOf(BareRuntime);
      expect(await (runtime as BareRuntime).retainedReleaseArtifact("dep_site")).toBe(release);
    } finally {
      await runtime.dispose?.();
    }
  }
});

it("keeps native host policy and ordinary Docker-only runtime restrictions", async () => {
  await expect(resolveTargetPlatform("local", "bare")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  await expect(resolveDeploymentRuntime({ ...site, meta: { ...site.meta, workload: "worker" } }))
    .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  await expect(resolveDeploymentRuntime({ ...site, meta: { ...site.meta, staticServeOutputDir: undefined } }))
    .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  vi.stubEnv("OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION", "false");
  for (const resolve of [resolveDeploymentRuntime, resolveDeploymentRuntimeForRead]) {
    await expect(resolve(site)).rejects.toMatchObject({ code: "HOST_EXECUTION_DISABLED" });
  }
});
