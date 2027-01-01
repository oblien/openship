import { afterEach, describe, expect, it, vi } from "vitest";
import { installVolumeArchive } from "../src/backup/common/volume-archive";
import type { ServiceHandle } from "../src/backup/types";
import { FakeAttachStream, harness } from "./helpers/docker-helper-harness";

/**
 * The backup helper streams a volume's archive over `attach()`. With the
 * daemon's default json-file driver, Docker ALSO writes every byte to
 * /var/lib/docker/containers — a second copy of the whole backup, inflated
 * further because json-file escapes binary. Observed on a live box: a 4.6 GB
 * volume produced a 12 GB log, so a backup spiked host disk by far more than
 * it read and only released it when the helper exited.
 *
 * Exercise the executor's actual helper configuration for each codec.
 */
vi.mock("../src/backup/common/volume-archive", () => ({
  installVolumeArchive: vi.fn(async () => {}),
}));
const attach = vi.hoisted(() => ({ stream: null as FakeAttachStream | null }));
vi.mock("../src/runtime/docker-exec-stream", async (original) => ({
  ...(await original<typeof import("../src/runtime/docker-exec-stream")>()),
  startAttachStream: async () => attach.stream!,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const service: ServiceHandle = {
  id: "svc_1",
  projectId: "prj_1",
  name: "db",
  image: "postgres:16",
  env: {},
  volumes: ["pgdata:/var/lib/postgresql/data"],
  containerId: null,
  projectSlug: "shop",
  namespaceVolumes: false,
};

describe("backup helper container", () => {
  it.each(["none", "gzip", "zstd"] as const)(
    "keeps %s capture read-only with logging disabled and cleanup owned by the executor",
    async (compression) => {
      const h = harness({ wait: 0 }, () => ({}));
      const executor = await h.executor();
      for (const exclude of [undefined, ["./archive.sqlite3*"]]) {
        attach.stream = new FakeAttachStream();
        const { stdout, awaitExit } = await executor.streamPath(service, "pgdata-0", {
          compression,
          exclude,
        });
        stdout.resume();
        attach.stream.finish();
        await awaitExit;
        expect(installVolumeArchive).toHaveBeenCalledTimes(exclude ? 1 : 0);
        expect(h.created.at(-1)).toMatchObject({
          Image: h.created[0].Image,
          NetworkDisabled: compression !== "zstd",
          HostConfig: {
            Mounts: [{ Type: "volume", Source: "pgdata", Target: "/mnt", ReadOnly: true }],
            AutoRemove: false,
            LogConfig: { Type: "none", Config: {} },
          },
        });
      }
      expect(h.pulledImages).toEqual(h.created.map((helper) => helper.Image));
      expect(h.removals).toHaveLength(2);
    },
  );

  it("removes the helper without starting it if reader installation failed", async () => {
    const h = harness({ wait: 0 });
    const executor = await h.executor();
    vi.mocked(installVolumeArchive).mockRejectedValueOnce(new Error("reader unavailable"));
    await expect(executor.streamPath(service, "pgdata-0", { exclude: ["cache"] })).rejects.toThrow(
      "reader unavailable",
    );
    expect(h.started()).toBe(false);
    expect(h.removals).toHaveLength(1);
  });
});
