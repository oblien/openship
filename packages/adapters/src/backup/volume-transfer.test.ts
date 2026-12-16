import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolvePlan, transferVolume, type TransferEndpoint } from "./volume-transfer";
import type { BackupExecutor, ExecExitInfo, ServiceHandle } from "./types";

const handle: ServiceHandle = {
  id: "svc",
  projectId: "proj",
  name: "db",
  image: null,
  env: {},
  volumes: [],
  containerId: null,
  projectSlug: "slug",
  namespaceVolumes: false,
};

/** Distinct src/dst executors → cross-daemon → the stream path (not direct). */
function streamExecs(chunks: Buffer[], sink: Buffer[]) {
  const src = {
    runtimeName: "docker",
    async streamPath() {
      const stdout = Readable.from(chunks);
      const awaitExit = new Promise<{ code: number; stderr: string }>((resolve) =>
        stdout.once("end", () => resolve({ code: 0, stderr: "" })),
      );
      return { stdout, awaitExit };
    },
  } as unknown as BackupExecutor;
  const dst = {
    runtimeName: "docker",
    async receiveStream(_s: ServiceHandle, _id: string, body: Readable) {
      let bytesWritten = 0;
      await pipeline(
        body,
        new Writable({
          write(chunk: Buffer, _enc, cb) {
            bytesWritten += chunk.length;
            sink.push(Buffer.from(chunk));
            cb();
          },
        }),
      );
      return { bytesWritten };
    },
  } as unknown as BackupExecutor;
  return { src, dst };
}

describe("transferVolume onProgress (stream mode)", () => {
  test("reports a monotonic byte count ending at the total moved", async () => {
    const chunks = [Buffer.from("aaaa"), Buffer.from("bb"), Buffer.from("cccc")];
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const sink: Buffer[] = [];
    const { src, dst } = streamExecs(chunks, sink);

    const progress: number[] = [];
    const from: TransferEndpoint = { exec: src, handle, sourceId: "vol" };
    const to: TransferEndpoint = { exec: dst, handle, sourceId: "vol" };
    const res = await transferVolume(from, to, {
      mode: "stream",
      onProgress: (n) => progress.push(n),
    });

    expect(res.strategy).toBe("stream");
    expect(res.bytesMoved).toBe(total);
    expect(Buffer.concat(sink).length).toBe(total);
    expect(progress[progress.length - 1]).toBe(total);
    expect([...progress]).toEqual([...progress].sort((a, b) => a - b));
  });
});

describe("streamed volume apply", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  function transfer(
    stdout: Readable,
    awaitExit: Promise<ExecExitInfo>,
    receiveStream: BackupExecutor["receiveStream"],
    signal?: AbortSignal,
  ) {
    const src = {
      runtimeName: "docker",
      streamPath: async () => ({ stdout, awaitExit }),
    } as unknown as BackupExecutor;
    const dst = { runtimeName: "docker", receiveStream } as unknown as BackupExecutor;
    return transferVolume(
      { exec: src, handle, sourceId: "src" },
      { exec: dst, handle, sourceId: "dst" },
      { mode: "stream", compression: "gzip", clearTarget: true, signal },
    );
  }

  function stagedTarget() {
    let receivedArchive: Buffer | undefined;
    const receiveStream: BackupExecutor["receiveStream"] = async (_service, _id, body) => {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(chunk);
      receivedArchive = Buffer.concat(chunks);
      return { bytesWritten: receivedArchive.length };
    };
    return { receiveStream, applied: () => receivedArchive !== undefined };
  }

  test("preserves the target when real tar exits nonzero with a readable archive", async () => {
    const archive = spawnSync("tar", [
      "-czf", "-", "-C", import.meta.dirname, "volume-transfer.test.ts",
      "missing-volume-transfer-fixture",
    ]);
    expect(archive.status).toBeGreaterThan(0);
    const listing = spawnSync("tar", ["-tzf", "-"], { input: archive.stdout });
    expect(listing.status).toBe(0);
    expect(listing.stdout.toString()).toContain("volume-transfer.test.ts");

    const target = stagedTarget();
    await expect(transfer(
      Readable.from([archive.stdout]),
      Promise.resolve({ code: archive.status!, stderr: archive.stderr.toString() }),
      target.receiveStream,
    )).rejects.toThrow(/Volume transfer failed.*missing-volume-transfer-fixture/);
    expect(target.applied()).toBe(false);
  });

  test.each([0, 1])("streams before delayed source exit %i and applies only on success", async (code) => {
    const chunk = Buffer.alloc(256 * 1024, 1);
    const { promise: staged, resolve: markStaged } = deferred<void>();
    const { promise: exit, resolve: resolveExit } = deferred<ExecExitInfo>();
    let applied = false;
    const result = transfer(Readable.from([chunk]), exit, async (_service, _id, body) => {
      for await (const received of body) {
        expect(received).toEqual(chunk);
        markStaged();
      }
      applied = true;
      return { bytesWritten: chunk.length };
    });

    await staged;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const appliedBeforeExit = applied;
    resolveExit({ code, stderr: "" });
    if (code === 0) {
      await expect(result).resolves.toMatchObject({ bytesMoved: chunk.length });
    } else {
      await expect(result).rejects.toThrow("Volume transfer failed (src): exit 1");
    }
    expect(appliedBeforeExit).toBe(false);
    expect(applied).toBe(code === 0);
  });

  test("rejects without applying if the source exit status is unavailable", async () => {
    const target = stagedTarget();
    await expect(transfer(
      Readable.from([Buffer.from("archive")]),
      Promise.reject(undefined),
      target.receiveStream,
    )).rejects.toThrow("Could not confirm source exit (src)");
    expect(target.applied()).toBe(false);
  });

  test("releases the source when the target rejects without consuming it", async () => {
    const source = new Readable({ read() {} });
    const { promise: exit, reject: rejectExit } = deferred<ExecExitInfo>();
    await expect(transfer(source, exit, async () => {
      throw new Error("destination unavailable");
    })).rejects.toThrow("destination unavailable");
    expect(source.destroyed).toBe(true);
    rejectExit(new Error("source stopped"));
  });

  test("cancels while waiting for the source exit after streaming", async () => {
    const source = Readable.from([Buffer.from("archive")]);
    const exit = new Promise<ExecExitInfo>(() => {});
    const { promise: streamed, resolve: markStreamed } = deferred<void>();
    const controller = new AbortController();
    const result = transfer(source, exit, async (_service, _id, body) => {
      for await (const _chunk of body) markStreamed();
      return { bytesWritten: 7 };
    }, controller.signal);

    await streamed;
    controller.abort();
    await expect(result).rejects.toThrow(/aborted/i);
    expect(source.destroyed).toBe(true);
  });
});

describe("resolvePlan still records adjustments", () => {
  test("rsync falls back to stream with a note (reserved)", () => {
    const ep = { exec: {} as BackupExecutor, handle, sourceId: "v" };
    const plan = resolvePlan(ep, { ...ep, exec: {} as BackupExecutor }, { mode: "rsync" });
    expect(plan.mode).toBe("stream");
    expect(plan.note).toMatch(/rsync/i);
  });
});
