/**
 * "Nothing to back up" is a failure, not a successful backup of nothing.
 *
 * `VolumeCopyProducer.produce` used to `return` when `listSources()` came back
 * empty, with a comment saying the orchestrator would record it as "a successful
 * zero-artifact run" — which it did. That is
 * [#611](https://github.com/oblien/openship/issues/611): a policy on the control
 * plane's own postgres finishing green in two seconds having uploaded nothing.
 *
 * The message is asserted, not just the throw, because it is the only thing the
 * operator sees and the two causes need different actions from them: a live
 * container that genuinely has no mounts, versus a service row Openship adopted and
 * therefore never recorded volumes for.
 */

import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { VolumeCopyProducer } from "../src/backup/producers/volume";
import type { BackupExecutor, BackupSource, ServiceHandle } from "../src/backup/types";

function service(over: Partial<ServiceHandle> = {}): ServiceHandle {
  return {
    id: "svc_1",
    projectId: "prj_1",
    name: "postgres",
    image: "postgres:16-alpine",
    env: {},
    volumes: [],
    containerId: null,
    projectSlug: "openship",
    namespaceVolumes: false,
    ...over,
  };
}

const executorWith = (sources: BackupSource[]) =>
  ({ listSources: async () => sources }) as unknown as BackupExecutor;

/** Drain the async generator so its throw surfaces. */
async function produce(svc: ServiceHandle, exec: BackupExecutor, opts = {}) {
  const out = [];
  for await (const a of VolumeCopyProducer.produce(svc, exec, opts as never)) out.push(a);
  return out;
}

describe("a service with no backupable source fails the run", () => {
  it("explains an adopted service — no container, so only recorded volumes were seen", async () => {
    // The reported shape: rows created from running containers carry no `volumes`,
    // and the bare executor can read nothing else.
    await expect(produce(service(), executorWith([]))).rejects.toThrow(
      /Nothing to back up.*no volumes or bind mounts found for service "postgres"/s,
    );
    await expect(produce(service(), executorWith([]))).rejects.toThrow(
      /No container was resolved for it/,
    );
  });

  it("explains a live container that genuinely has no mounts", async () => {
    // Same failure, different diagnosis — and the container id is the evidence.
    await expect(
      produce(service({ containerId: "abcdef0123456789" }), executorWith([])),
    ).rejects.toThrow(/live container \(abcdef012345\) reports no volume or bind mounts/);
  });

  it("fails when every source is tmpfs, naming what it found", async () => {
    // tmpfs holds nothing across a restart, so filtering it out leaves nothing —
    // the same "captured nothing" outcome one step later.
    await expect(
      produce(
        service({ containerId: "c1" }),
        executorWith([{ id: "scratch", source: "", target: "/tmp", type: "tmpfs" }]),
      ),
    ).rejects.toThrow(/only mounts are tmpfs.*scratch \(tmpfs\)/s);
  });

  it("fails when the policy selects source ids the service does not have", async () => {
    await expect(
      produce(
        service({ containerId: "c1" }),
        executorWith([{ id: "pgdata", source: "pgdata", target: "/var/lib", type: "volume" }]),
        { sourceIds: ["typo-data"] },
      ),
    ).rejects.toThrow(/Selected backup source "typo-data" is missing.*No partial snapshot/s);
  });

  it("still produces normally when there IS a volume", async () => {
    // The guard must not be so eager that it fails an honest volume backup.
    const exec = {
      listSources: async () => [
        { id: "pgdata", source: "openship-pgdata", target: "/var/lib", type: "volume" as const },
      ],
      streamPath: async () => ({
        stdout: (await import("node:stream")).Readable.from([Buffer.from("tar")]),
        awaitExit: Promise.resolve({ code: 0, stderr: "" }),
      }),
    } as unknown as BackupExecutor;

    const artifacts = await produce(service({ containerId: "c1" }), exec);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.name).toMatch(/^volume-openship-pgdata-[a-f0-9]{16}\.tar\.zst$/);
  });
});

describe("service-wide volume capture", () => {
  const svc = service({ containerId: "c1" });

  function harness(failure?: "pause" | "start" | "tar" | "resume") {
    const events: string[] = [];
    const executor = {
      listSources: async () => ["data", "logs", "skip"].map(id => ({
        id, source: id, target: "/" + id, type: "volume" as const,
      })),
      pauseForBackup: async () => {
        events.push("pause");
        if (failure === "pause") throw new Error("already paused");
        return async () => {
          events.push("resume");
          if (failure === "resume") throw new Error("resume failed");
        };
      },
      streamPath: async (_service, id, opts) => {
        expect(opts?.quiesce).toBeUndefined();
        events.push(id);
        if (id === "logs" && failure === "start") throw new Error("helper failed");
        return {
          stdout: Readable.from(["tar"]),
          awaitExit: Promise.resolve({
            code: id === "logs" && failure === "tar" ? 1 : 0, stderr: "file disappeared",
          }),
        };
      },
    } satisfies Pick<BackupExecutor, "listSources" | "pauseForBackup" | "streamPath">;
    return { executor: executor as BackupExecutor, events };
  }

  it.each([
    ["data-16", "data"],
    ["data-0", "data-0"],
  ])("does not substitute a shorter volume for missing %s (current id %s)", async (wanted, id) => {
    const { executor, events } = harness();
    executor.listSources = async () => [{ id, source: "data", target: "/data", type: "volume" }];
    await expect(produce(svc, executor, { quiesce: true, sourceIds: [wanted] })).rejects.toThrow(/missing/);
    expect(events).toEqual([]);
  });

  it("selects the named store when another mount has the same generated id", async () => {
    const { executor, events } = harness();
    executor.listSources = async () => [
      { id: "data-0", source: "data", target: "/one", type: "volume" },
      { id: "data-0-1", source: "data-0", target: "/two", type: "volume" },
    ];
    const artifacts = await produce(svc, executor, { sourceIds: ["data-0"] });
    expect(artifacts.map(a => a.metadata.volumeSource)).toEqual(["data-0"]);
    expect(events).toEqual(["data-0-1"]);
  });

  it("captures a selected physical store once when mounted at two paths", async () => {
    const { executor, events } = harness();
    executor.listSources = async () => ["/one", "/two"].map(target => ({
      id: "data", source: "data", type: "volume" as const, target,
    }));
    await produce(svc, executor, { sourceIds: ["data"] });
    expect(events).toEqual(["data"]);
  });

  const opts = { quiesce: true, sourceIds: ["data", "logs", "data"] };

  it("pauses once across the selected stores, with live capture still the default", async () => {
    const { executor, events } = harness();
    const frozen = await produce(svc, executor, opts);
    expect(events).toEqual(["pause", "data", "logs", "resume"]);
    expect(frozen.map(a => a.metadata.consistency)).toEqual(["quiesced", "quiesced"]);
    events.length = 0;
    const live = await produce(svc, executor, { sourceIds: opts.sourceIds });
    expect(events).toEqual(["data", "logs"]);
    expect(live.map(a => a.metadata.consistency)).toEqual(["crash", "crash"]);
  });

  it.each([
    ["start", "helper failed"],
    ["tar", "tar exited 1 while backing up logs: file disappeared"],
    ["resume", "resume failed"],
  ] as const)("fails the run and attempts resume once on %s failure", async (failure, message) => {
    const { executor, events } = harness(failure);
    await expect(produce(svc, executor, opts)).rejects.toThrow(message);
    expect(events).toEqual(["pause", "data", "logs", "resume"]);
  });

  it("validates the full selection before pausing and never releases someone else's pause", async () => {
    const { executor, events } = harness("pause");
    await expect(produce(svc, executor, { ...opts, sourceIds: ["data", "missing"] })).rejects.toThrow(/missing/);
    expect(events).toEqual([]);
    await expect(produce(svc, executor, opts)).rejects.toThrow("already paused");
    expect(events).toEqual(["pause"]);
    delete executor.pauseForBackup;
    await expect(produce(svc, executor, opts)).rejects.toThrow(/require a Docker runtime/);
    expect(events).toEqual(["pause"]);
  });
});
