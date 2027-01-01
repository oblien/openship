import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@repo/core";
import { DelayedError, type QueueBase, type QueueOptions } from "bullmq";

const observed = vi.hoisted(() => ({ queues: [] as QueueBase[] }));

vi.mock("../src/engine/config/env", () => ({ env: { REDIS_URL: "redis://unused.invalid" } }));
vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: class extends EventEmitter {
      disconnect() {}
    },
  };
});
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bullmq")>();
  const { EventEmitter } = await import("node:events");
  class OfflineConnection extends EventEmitter {
    async close() {}
  }
  // Exercise BullMQ's real option defaults and key/client naming without Redis I/O.
  function queue(name: string, options: QueueOptions) {
    const instance = new actual.QueueBase(
      name,
      options,
      OfflineConnection as unknown as typeof actual.RedisConnection,
    );
    observed.queues.push(instance);
    return instance;
  }
  return {
    ...actual,
    Queue: class {
      constructor(name: string, options: QueueOptions) {
        return queue(name, options);
      }
    },
    Worker: class {
      constructor(name: string, processFn: unknown, options: QueueOptions) {
        return Object.assign(queue(name, options), { processFn });
      }
    },
  };
});

import { BullMQJobRunner } from "../src/engine/lib/job-runner/bullmq";

const runners: BullMQJobRunner[] = [];
beforeEach(() => {
  observed.queues.length = 0;
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()));
  vi.unstubAllEnvs();
});

async function start(namespace?: string) {
  vi.stubEnv("OPENSHIP_INSTANCE_NAMESPACE", namespace);
  const runner = new BullMQJobRunner();
  runners.push(runner);
  await runner.start({ processRun: async () => {} });
}

describe("backup queue namespace compatibility", () => {
  it("preserves BullMQ's existing API queue defaults when no native namespace is configured", async () => {
    await start();
    expect(observed.queues).toHaveLength(4);
    for (const queue of observed.queues) {
      expect(queue.qualifiedName).toBe(`bull:${queue.name}`);
      expect(queue.clientName()).toBe(`bull:${Buffer.from(queue.name).toString("base64")}`);
      expect(queue.opts.prefix).toBe("bull");
    }
  });

  it("gives each native installation its own queue keys and matching workers", async () => {
    await start("installation-a");
    await start("installation-b");
    expect(observed.queues).toHaveLength(8);
    for (const [index, namespace] of ["installation-a", "installation-b"].entries()) {
      const [run, recurring, runWorker, recurringWorker] = observed.queues.slice(
        index * 4,
        index * 4 + 4,
      );
      expect(run!.qualifiedName).toBe(`${namespace}:backup-run`);
      expect(recurring!.qualifiedName).toBe(`${namespace}:backup-recurring`);
      expect(runWorker!.keys).toEqual(run!.keys);
      expect(recurringWorker!.keys).toEqual(recurring!.keys);
    }
    expect(observed.queues[0]!.toKey("wait")).not.toBe(observed.queues[4]!.toKey("wait"));
  });
});

describe("backup workspace admission", () => {
  async function processor(processRun: (id: string) => Promise<void>) {
    const runner = new BullMQJobRunner();
    runners.push(runner);
    await runner.start({ processRun });
    const worker = observed.queues.find(
      queue => queue.name === "backup-run" && "processFn" in queue,
    ) as QueueBase & { processFn: (job: unknown, token?: string) => Promise<void> };
    return worker.processFn;
  }

  it("keeps the original delivery through a long build and runs it when admitted", async () => {
    const busy = new AppError("in use", 409, "CLOUD_WORKSPACE_ACTIVITY_BUSY");
    const run = vi.fn().mockRejectedValue(busy);
    const processJob = await processor(run);
    const job = { data: { runId: "original" }, attemptsMade: 0, moveToDelayed: vi.fn() };
    const start = Date.now();
    for (let i = 0; i < 5; i++) {
      await expect(processJob(job, "owner")).rejects.toBeInstanceOf(DelayedError);
    }
    expect(job.moveToDelayed).toHaveBeenCalledTimes(5);
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "owner");
    expect(job.moveToDelayed.mock.calls[0]![0]).toBeGreaterThanOrEqual(start + 30_000);
    run.mockResolvedValueOnce(undefined);
    await expect(processJob(job, "owner")).resolves.toBeUndefined();
    expect(run).toHaveBeenLastCalledWith("original");
    expect(job.moveToDelayed).toHaveBeenCalledTimes(5);
  });

  it("preserves normal failures and never reports a delay after losing queue ownership", async () => {
    const conflict = new AppError("changed", 409, "CLOUD_WORKSPACE_ACTIVITY_CHANGED");
    const busy = new AppError("in use", 409, "CLOUD_WORKSPACE_ACTIVITY_BUSY");
    const lost = new Error("lost lock");
    const run = vi.fn().mockRejectedValueOnce(conflict).mockRejectedValue(busy);
    const processJob = await processor(run);
    const job = { data: { runId: "original" }, attemptsMade: 0, moveToDelayed: vi.fn().mockRejectedValue(lost) };
    await expect(processJob(job, "owner")).rejects.toBe(conflict);
    await expect(processJob(job)).rejects.toBe(busy);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    await expect(processJob(job, "stale")).rejects.toBe(lost);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });
});
