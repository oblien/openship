import { beforeEach, expect, it, vi } from "vitest";
import type { CommandExecutor } from "../types";
import { privilegedExecutor } from "../system/privilege";
import { protectedBuildCacheHostExecutor } from "./docker-build-cache-executor";
import { DOCKER_BUILD_STORAGE_COMMAND, dockerBuildStorageCommand, parseBuildStorage } from "./docker-build-cache";
vi.mock("../system/privilege", () => ({ privilegedExecutor: vi.fn() }));
const gate = vi.mocked(privilegedExecutor);
beforeEach(() => vi.clearAllMocks());
function fixture(elevation: "root" | "sudo" | "none" = "sudo", os = "linux") {
  const login = { exec: vi.fn(async () => "/docker root") } as unknown as CommandExecutor;
  const host = {
    exec: vi.fn(async () => "measured"),
  } as unknown as CommandExecutor;
  gate.mockResolvedValue({
    supported: true,
    value: { executor: elevation === "root" ? login : host, elevation, profile: { os } },
  } as never);
  return { login, host };
}
it("resolves the user's Docker storage before running quoted filesystem reads under sudo", async () => {
  const h = fixture();
  const cache = await protectedBuildCacheHostExecutor(h.login);
  await expect(cache.readStorage({ timeout: 1234 })).resolves.toBe(
    "measured",
  );
  expect(h.login.exec).toHaveBeenCalledExactlyOnceWith(
    "docker info --format '{{.DockerRootDir}}'",
    { timeout: 1234 },
  );
  expect(h.host.exec).toHaveBeenCalledExactlyOnceWith(dockerBuildStorageCommand("/docker root"), {
    timeout: 1234,
  });
  expect(vi.mocked(h.host.exec).mock.calls[0]![0]).not.toContain("docker info");
  expect(gate).toHaveBeenCalledWith(h.login, "Managing remote Docker build cache", {
    onRefusedHost: "proceed",
  });
});
it("elevates only the dedicated cache view and preserves the original executor", async () => {
  const h = fixture();
  const cache = await protectedBuildCacheHostExecutor(h.login);
  await cache.measureVolume("/cache/project", 15_000);
  expect(h.host.exec).toHaveBeenCalledWith("du -sk -- '/cache/project'", { timeout: 15_000 });
  expect(h.login.exec).not.toHaveBeenCalled();
});
it("retains an already-root executor without changing Docker context", async () => {
  const h = fixture("root");
  const cache = await protectedBuildCacheHostExecutor(h.login);
  await cache.readStorage();
  expect(h.login.exec).toHaveBeenCalledExactlyOnceWith(DOCKER_BUILD_STORAGE_COMMAND, undefined);
});
it.each(["relative", "", "/valid\nwrong"])(
  "refuses an invalid daemon path %j before privileged filesystem access",
  async (path) => {
    const h = fixture();
    vi.mocked(h.login.exec).mockResolvedValue(path);
    const cache = await protectedBuildCacheHostExecutor(h.login);
    await expect(cache.readStorage()).rejects.toMatchObject({
      code: "BUILD_STORAGE_UNKNOWN",
    });
    expect(h.host.exec).not.toHaveBeenCalled();
  },
);
it("rejects a login without root/sudo before host cache writes", async () => {
  const h = fixture("none");
  await expect(protectedBuildCacheHostExecutor(h.login)).rejects.toMatchObject({
    code: "BUILD_METADATA_PROTECTION_UNAVAILABLE",
  });
  expect(h.login.exec).not.toHaveBeenCalled();
  expect(h.host.exec).not.toHaveBeenCalled();
});
it("keeps privilege refusal explicit", async () => {
  const h = fixture();
  gate.mockResolvedValue({ supported: false, reason: "Passwordless sudo is unavailable" } as never);
  await expect(protectedBuildCacheHostExecutor(h.login)).rejects.toThrow(
    "Passwordless sudo is unavailable",
  );
  expect(h.host.exec).not.toHaveBeenCalled();
});

it.each([
  ["24.0.9", "bind-nonrecursive"],
  ["25.0.0", "bind-recursive=disabled"],
  ["29.7.2", "bind-recursive=disabled"],
])("reads macOS storage through the Docker %s client with %s", async (version, bindOption) => {
  const h = fixture("sudo", "darwin");
  vi.mocked(h.login.exec).mockImplementation(async (command) => {
    if (command === "docker --version") return `Docker version ${version}, build test`;
    if (command.startsWith("docker info")) return "/var/lib/docker";
    if (command.includes('source=/var/lib/docker"') && command.includes("df -Pk"))
      return "OPENSHIP_STORAGE 104857600 52428800\nOPENSHIP_INODES 0 0";
    if (command.includes('source=/var/lib/docker/volumes/cache,_data"') && command.includes("du -sk"))
      return "4096\t/storage";
    throw new Error(`unexpected command: ${command}`);
  });
  const cache = await protectedBuildCacheHostExecutor(h.login);
  expect(parseBuildStorage(await cache.readStorage())).toEqual({
    totalBytes: 100 * 1024 ** 3,
    freeBytes: 50 * 1024 ** 3,
    freeInodes: null,
  });
  const path = "/var/lib/docker/volumes/cache,_data";
  await expect(cache.measureVolume(path, 120_000)).resolves.toBe("4096\t/storage");
  expect(h.host.exec).not.toHaveBeenCalled();
  const commands = vi.mocked(h.login.exec).mock.calls.map(([command]) => command);
  expect(commands.filter((command) => command === "docker --version")).toHaveLength(1);
  const probes = commands.filter((command) => command.startsWith("docker run"));
  expect(probes).toHaveLength(2);
  for (const probe of probes) {
    expect(probe).toContain(`target=/storage,readonly,${bindOption}`);
    expect(probe).toContain("--network none --read-only --cap-drop ALL");
  }
  expect(h.login.exec).toHaveBeenLastCalledWith(
    expect.stringContaining("--cap-add DAC_READ_SEARCH"),
    { timeout: 120_000 },
  );
  await cache.readMtime("/var/lib/openship/build-cache/cache");
  expect(h.host.exec).toHaveBeenCalledWith(expect.stringContaining("stat -f %m"));
});
