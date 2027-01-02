import { afterEach, expect, it, vi } from "vitest";
import { inspectBuildServer } from "@repo/platform/engine/modules/system/build-server-probe";

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("@repo/adapters", async (original) => ({
  ...(await original<typeof import("@repo/adapters")>()),
  createExecutor: () => ({ exec, dispose: async () => {} }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  exec.mockReset();
});

it.each([
  ["missing", null, null],
  ['{"Labels":{}}', false, "worker"],
  ["not-json", null, "worker"],
] as const)("checks the protected worker without bootstrapping it (%s)", async (image, buildKit, reason) => {
  vi.stubEnv("OPENSHIP_DOCKER_BUILD_DRIVER", undefined);
  const id = "0123456789abcdef";
  exec.mockImplementation(async (cmd: string) => {
    if (cmd === "true") return "";
    if (cmd.startsWith("docker info"))
      return JSON.stringify({ ID: id, OSType: "linux", Architecture: "amd64", SecurityOptions: [] });
    if (cmd.startsWith("docker --host")) return id;
    if (cmd.startsWith("awk")) return "1000\n2000";
    if (cmd.includes("docker image inspect")) return image;
    if (cmd.includes("buildx version") || cmd.includes("sudo -n")) return "yes";
    throw new Error(cmd);
  });
  const { status } = await inspectBuildServer({
    purpose: "build_only",
    sshHost: "10.0.0.4",
    sshHostKey: "pinned",
    sshAuthMethod: "password",
    sshPassword: "fixture",
  });
  expect(status).toMatchObject({ online: true, driver: "docker-container", buildKit, reason });
  expect(exec.mock.calls.some(([cmd]) => /docker (pull|build |run )/.test(cmd))).toBe(false);
});
