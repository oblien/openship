import { describe, expect, it, vi } from "vitest";

import { DockerRuntime } from "./docker";
import { buildCacheFilesystem, projectBuildCacheVolume } from "./docker-build-cache";
import {
  currentManagedCommandTracking,
  withManagedCommandTracking,
} from "./cloud/command-tracking";

function runtimeWithDial(dial: ReturnType<typeof vi.fn>): DockerRuntime {
  const runtime = Object.create(DockerRuntime.prototype) as DockerRuntime & Record<string, unknown>;
  Object.assign(runtime, { _docker: { modem: { dial } } });
  return runtime;
}

describe("DockerRuntime.pruneBuildCache", () => {
  it("sends bounded prune policy to POST /build/prune and normalizes the result", async () => {
    const dial = vi.fn((options, callback) =>
      callback(null, { CachesDeleted: ["cache-a", "cache-b"], SpaceReclaimed: 4096 }),
    );
    const runtime = runtimeWithDial(dial);

    await expect(
      runtime.pruneBuildCache({
        all: true,
        keepStorageBytes: 5 * 1024 ** 3,
        filters: { until: ["24h"] },
      }),
    ).resolves.toEqual({ cachesDeleted: ["cache-a", "cache-b"], spaceReclaimed: 4096 });

    expect(dial).toHaveBeenCalledOnce();
    expect(dial.mock.calls[0]?.[0]).toMatchObject({
      path: "/build/prune?",
      method: "POST",
      options: {
        _query: {
          all: true,
          "keep-storage": 5 * 1024 ** 3,
          filters: { until: ["24h"] },
        },
        _body: {},
      },
    });
  });

  it("omits keep-storage for an explicit full prune", async () => {
    const dial = vi.fn((options, callback) => callback(null, { SpaceReclaimed: 0 }));
    const runtime = runtimeWithDial(dial);

    await expect(runtime.pruneBuildCache({ all: true })).resolves.toEqual({
      cachesDeleted: [],
      spaceReclaimed: 0,
    });

    expect(dial.mock.calls[0]?.[0].options._query).toEqual({ all: true });
  });

  it("rejects invalid retention values before contacting Docker", async () => {
    const dial = vi.fn();
    const runtime = runtimeWithDial(dial);

    await expect(runtime.pruneBuildCache({ keepStorageBytes: -1 })).rejects.toThrow(
      "keepStorageBytes must be a non-negative safe integer",
    );
    expect(dial).not.toHaveBeenCalled();
  });

  it("propagates daemon errors", async () => {
    const dial = vi.fn((_options, callback) => callback(new Error("daemon unavailable"), null));
    const runtime = runtimeWithDial(dial);

    await expect(runtime.pruneBuildCache({ all: true })).rejects.toThrow("daemon unavailable");
  });
});

describe("managed project cache cleanup", () => {
  const STORAGE = { totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3, freeInodes: 100 };
  function cacheRuntime(
    transport: "cloud" | "ssh" = "cloud",
    buildCacheBudgetBytes?: () => Promise<number | null>,
  ) {
    const runtime = Object.create(DockerRuntime.prototype) as DockerRuntime & {
      clearManagedProjectBuildCache(projectId: string): Promise<void>;
    };
    let attached = true;
    let protectedIds: string[] = [];
    let pending = 0;
    let deferAcks = false;
    const calls: string[] = [];
    const exec = vi.fn(async (command: string) => {
      calls.push(command);
      if (deferAcks && command.startsWith("docker ")) {
        pending++;
        currentManagedCommandTracking()!.defer(
          new Promise((resolve) =>
            setTimeout(() => {
              pending--;
              resolve();
            }, 5),
          ),
        );
      }
      if (command.includes("OPENSHIP_BUILD_WORKERS_STOPPED")) {
        attached = false;
        return "OPENSHIP_BUILD_WORKERS_STOPPED\n";
      }
      if (command.includes("df -Pk"))
        return "OPENSHIP_STORAGE 104857600 52428800\nOPENSHIP_INODES 100000\n";
      if (command.startsWith("du ")) return "1024\t/cache/state\n";
      return "";
    });
    const remove = vi.fn(async () => {
      calls.push("remove-volume");
    });
    const dial = vi.fn((_options, callback) =>
      callback(null, {
        CachesDeleted: ["native-cache"],
        SpaceReclaimed: 4096,
      }),
    );
    const volume = {
      Name: projectBuildCacheVolume("p1"),
      CreatedAt: new Date().toISOString(),
      Mountpoint: "/cache/state",
      Labels: { "openship.build-cache": "1", "openship.build-cache.project": "p1" },
    };
    Object.assign(runtime, {
      buildCacheHostExecutor: vi.fn(async () => buildCacheFilesystem({ exec })),
      connectionOptions: {
        transport,
        executor: { exec },
        buildCacheProtection: async () => ({ projectIds: protectedIds, all: pending > 0 }),
        buildCacheBudgetBytes,
      },
      provisionLock: {
        run: async (work: () => Promise<void>) => {
          calls.push("lock");
          try {
            return await work();
          } finally {
            calls.push("unlock");
          }
        },
      },
      _docker: {
        modem: { dial },
        listVolumes: async () => ({ Volumes: [volume] }),
        listContainers: async () => (attached ? [{ Mounts: [{ Name: volume.Name }] }] : []),
        getVolume: () => ({ inspect: async () => volume, remove }),
      },
    });
    type WorkerConfig = { buildWorkerCacheConfig(storage: typeof STORAGE): Promise<string> };
    return {
      runtime,
      workerConfig: (storage: typeof STORAGE) =>
        (runtime as unknown as WorkerConfig).buildWorkerCacheConfig(storage),
      calls,
      remove,
      exec,
      dial,
      idle: () => {
        attached = false;
      },
      deferAcks: () => {
        deferAcks = true;
      },
      protect: () => {
        protectedIds = ["p1"];
      },
    };
  }

  it("collects idle project state without touching the daemon's native BuildKit cache", async () => {
    const h = cacheRuntime();
    h.idle();
    await expect(h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0 })).resolves.toEqual({
      cachesDeleted: [projectBuildCacheVolume("p1")],
      spaceReclaimed: 1024 * 1024,
    });
    expect(h.remove).toHaveBeenCalledOnce();
    expect(h.dial).not.toHaveBeenCalled();
    expect(h.calls[0]).toBe("lock");
    expect(h.calls.at(-1)).toBe("unlock");
  });

  it("gives background retention a longer scan deadline than build admission", async () => {
    const h = cacheRuntime();
    h.idle();
    await h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 5 * 1024 ** 3 });
    expect(h.exec).toHaveBeenCalledWith("du -sk -- '/cache/state'", { timeout: 120_000 });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("keeps idle project state under the disk budget during automatic retention", async () => {
    const h = cacheRuntime();
    h.idle();
    // keepStorageBytes is the native Docker Engine target; managed caches follow the host's disk.
    await expect(
      h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0, automaticRetention: true }),
    ).resolves.toEqual({ cachesDeleted: [], spaceReclaimed: 0 });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("applies the server's configured budget to collection and the worker's BuildKit GC", async () => {
    // The idle cache is 1 MiB: a 512 KiB budget evicts it, the automatic disk share keeps it.
    const h = cacheRuntime("ssh", async () => 512 * 1024);
    h.idle();
    await expect(
      h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0, automaticRetention: true }),
    ).resolves.toEqual({
      cachesDeleted: [projectBuildCacheVolume("p1")],
      spaceReclaimed: 1024 * 1024,
    });
    await expect(h.workerConfig(STORAGE)).resolves.toContain(`maxUsedSpace = ${512 * 1024}`);
  });

  it("falls back to the automatic budget when the server setting cannot be read", async () => {
    const h = cacheRuntime("ssh", async () => {
      throw new Error("settings unavailable");
    });
    h.idle();
    await expect(
      h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0, automaticRetention: true }),
    ).resolves.toEqual({ cachesDeleted: [], spaceReclaimed: 0 });
    await expect(h.workerConfig(STORAGE)).resolves.toContain(`maxUsedSpace = ${20 * 1024 ** 3}`);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("preserves attached project state without falling through to native pruning", async () => {
    const h = cacheRuntime();
    await expect(h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0 })).resolves.toEqual({
      cachesDeleted: [],
      spaceReclaimed: 0,
    });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("rejects Engine-only filters before any Cloud cache mutation", async () => {
    const h = cacheRuntime();
    h.idle();
    await expect(h.runtime.pruneBuildCache({ filters: { until: ["24h"] } })).rejects.toMatchObject({
      code: "CLOUD_BUILD_CACHE_FILTER_UNSUPPORTED",
    });
    expect(h.calls).toEqual([]);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("refuses Cloud cleanup without the managed executor instead of pruning the daemon", async () => {
    const h = cacheRuntime();
    Object.assign(h.runtime.connectionOptions!, { executor: undefined });
    await expect(h.runtime.pruneBuildCache()).rejects.toMatchObject({
      code: "CLOUD_BUILD_EXECUTOR_UNAVAILABLE",
    });
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("detaches an idle managed worker before removing its retained cache under the host lock", async () => {
    const h = cacheRuntime();
    await h.runtime.clearManagedProjectBuildCache("p1");
    expect(h.remove).toHaveBeenCalledOnce();
    expect(h.calls[0]).toBe("lock");
    expect(h.calls.at(-1)).toBe("unlock");
    expect(h.calls.findIndex((command) => command.includes("openship-cache-"))).toBeLessThan(
      h.calls.indexOf("remove-volume"),
    );
  });

  it("drains its own deferred exit acknowledgements before checking cache protection", async () => {
    const h = cacheRuntime();
    h.deferAcks();
    await withManagedCommandTracking({ record: async () => {}, complete: async () => {} }, () =>
      h.runtime.clearManagedProjectBuildCache("p1"),
    );
    expect(h.remove).toHaveBeenCalledOnce();
  });

  it("leaves the worker and volume intact while durable project commands are pending", async () => {
    const h = cacheRuntime();
    h.protect();
    await expect(h.runtime.clearManagedProjectBuildCache("p1")).rejects.toMatchObject({
      code: "CLOUD_COMMAND_EXIT_UNCONFIRMED",
    });
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
  it("clears SSH worker state through the same collector without native pruning", async () => {
    const h = cacheRuntime("ssh");
    h.idle();
    await expect(h.runtime.pruneBuildCache({ all: true, keepStorageBytes: 0 })).resolves.toMatchObject({
      cachesDeleted: [projectBuildCacheVolume("p1")],
    });
    expect(h.remove).toHaveBeenCalledOnce();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("keeps attached SSH state protected and rejects filters for the wrong collector", async () => {
    const h = cacheRuntime("ssh");
    await expect(h.runtime.pruneBuildCache()).resolves.toEqual({ cachesDeleted: [], spaceReclaimed: 0 });
    await expect(h.runtime.pruneBuildCache({ filters: { until: ["24h"] } })).rejects.toMatchObject({ code: "BUILD_CACHE_FILTER_UNSUPPORTED" });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it.each([false, true])("deletes SSH project build cache independently of application-volume wipe=%s", async wipeVolumes => {
    const h = cacheRuntime("ssh");
    await h.runtime.cleanupProject("p1", { wipeVolumes });
    expect(h.remove).toHaveBeenCalledOnce();
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("preserves an SSH project's worker/cache while its command remains protected", async () => {
    const h = cacheRuntime("ssh");
    h.protect();
    await expect(h.runtime.cleanupProject("p1")).rejects.toMatchObject({ code: "CLOUD_COMMAND_EXIT_UNCONFIRMED" });
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("refuses missing SSH execution access instead of pruning native caches or claiming project cleanup", async () => {
    const h = cacheRuntime("ssh");
    Object.assign(h.runtime.connectionOptions!, { executor: undefined });
    await expect(h.runtime.pruneBuildCache()).rejects.toMatchObject({ code: "BUILD_METADATA_PROTECTION_UNAVAILABLE" });
    await expect(h.runtime.cleanupProject("p1")).rejects.toMatchObject({ code: "BUILD_METADATA_PROTECTION_UNAVAILABLE" });
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("leaves local native cache cleanup to its existing host policy during project teardown", async () => {
    const dial = vi.fn();
    await runtimeWithDial(dial).cleanupProject("p1", { wipeVolumes: true });
    expect(dial).not.toHaveBeenCalled();
  });

});
