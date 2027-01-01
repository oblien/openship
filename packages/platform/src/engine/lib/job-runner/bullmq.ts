/**
 * BullMQ-backed JobRunner.
 *
 * Owns three queues:
 *   `backup-run`       — one-shot run jobs. Concurrency 2 per worker.
 *   `backup-schedule`  — repeat jobs for cron-scheduled policies. Each
 *                        tick enqueues an onTick callback invocation.
 *   `backup-recurring` — repeat jobs for system-internal recurring
 *                        tasks (retention prune, etc.). Same shape as
 *                        backup-schedule but separated so we don't
 *                        mix user policies and infrastructure jobs.
 *
 * The recurring-job callback is in-memory (a Map<jobId, onTick>).
 * BullMQ has the cron schedule + fires at each tick; the worker
 * receives only the jobId and looks up the callback. Persisted command/system
 * jobs can also be resolved by a consumer that has not registered them locally.
 */

import { AppError } from "@repo/core";
import { diagnosticTraceparent, observedAllSettled, reportError, reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { observeBackground } from "@repo/core/diagnostics/node";
import { DelayedError, getNextMillis, Queue, Worker, type ConnectionOptions } from "bullmq";
import IORedis from "ioredis";
import { env } from "../../config/env";
import { parseCron } from "../cron";
import type { JobRunner, JobRunnerStartOptions } from "./types";

const BACKUP_RETRY_MS = 30_000;
const Q_RUN = "backup-run";
const Q_RECURRING = "backup-recurring";

export class BullMQJobRunner implements JobRunner {
  readonly name = "bullmq" as const;

  private connection: IORedis | null = null;
  private runQueue: Queue<{ runId: string }> | null = null;
  private recurringQueue: Queue<{ jobId: string }> | null = null;
  private runWorker: Worker<{ runId: string }> | null = null;
  private recurringWorker: Worker<{ jobId: string }> | null = null;
  private readonly recurringCallbacks = new Map<string, () => Promise<void>>();
  private started = false;

  private getConnection(): IORedis {
    if (!this.connection) {
      this.connection = new IORedis(env.REDIS_URL, {
        lazyConnect: false,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
      this.connection.on("error", (err) => {
        errorDiagnostics.warn("platform/engine/lib/job-runner/bullmq", "[job-runner:bullmq] Redis error:", err);
      });
    }
    return this.connection;
  }

  private connectionOpts(): ConnectionOptions {
    // bullmq's bundled ioredis types diverge from ours; structurally
    // compatible, cast through unknown.
    return this.getConnection() as unknown as ConnectionOptions;
  }

  async start(opts: JobRunnerStartOptions): Promise<void> {
    if (this.started) return;
    this.started = true;

    const conn = this.connectionOpts();
    const namespace = process.env.OPENSHIP_INSTANCE_NAMESPACE;
    // Omit an absent prefix so BullMQ retains its existing queue and client defaults.
    const queueScope = namespace ? { prefix: namespace } : {};

    this.runQueue = new Queue(Q_RUN, {
      ...queueScope,
      connection: conn,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: BACKUP_RETRY_MS },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 1000 },
      },
    });
    this.recurringQueue = new Queue(Q_RECURRING, {
      ...queueScope,
      connection: conn,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 200 },
      },
    });

    this.runWorker = new Worker<{ runId: string; traceparent?: string }>(
      Q_RUN,
      async (job, token) => {
        const { runId } = job.data;
        if (!runId) throw new Error("backup-run job missing runId");
        const deferred = await observeBackground(
          { component: "backup-runner", runId, attempt: job.attemptsMade + 1 },
          async () => {
            try {
              await opts.processRun(runId);
            } catch (error) {
              if (!token || !(error instanceof AppError) || error.code !== "CLOUD_WORKSPACE_ACTIVITY_BUSY")
                throw error;
              // A build can own the workspace longer than all three retries.
              // Keep this delivery. The orchestrator rechecks queued state on
              // every attempt, including cancellations and the 6h stale sweep.
              await job.moveToDelayed(Date.now() + BACKUP_RETRY_MS, token);
              return true;
            }
            return false;
          },
          { parent: job.data.traceparent },
        );
        // BullMQ control flow belongs outside the error-reporting span.
        if (deferred) throw new DelayedError();
      },
      { connection: conn, concurrency: 2, ...queueScope },
    );

    this.recurringWorker = new Worker<{ jobId: string }>(
      Q_RECURRING,
      async (job) => {
        const { jobId } = job.data;
        const cb = this.recurringCallbacks.get(jobId);
        if (!cb) {
          // The job may have been created on another API replica. The shared
          // resolver checks the current row; deleted/disabled schedules no-op.
          await observeBackground({ component: "job-runner", jobId, attempt: job.attemptsMade + 1 }, async () => { await opts.processRecurring?.(jobId); });
          return;
        }
        await observeBackground({ component: "job-runner", jobId, attempt: job.attemptsMade + 1 }, cb);
      },
      {
        connection: conn,
        concurrency: 4,
        ...queueScope,
        settings: {
          // Redis can still contain schedules written by v4 of cron-parser.
          // Normalize them before BullMQ calculates the next repeat on a worker.
          repeatStrategy: (millis, opts) => getNextMillis(millis, opts.pattern
            ? { ...opts, pattern: parseCron(opts.pattern).toString() }
            : opts),
        },
      },
    );

    this.runWorker.on("failed", (job, err) =>
      reportError(err, { kind: "background", component: "backup-runner", runId: job?.data.runId, attempt: job ? job.attemptsMade : undefined, handled: true }),
    );
    this.recurringWorker.on("failed", (job, err) =>
      reportError(err, { kind: "background", component: "job-runner", jobId: job?.data.jobId, attempt: job ? job.attemptsMade : undefined, handled: true }),
    );
    // Queue transport failures are EventEmitter errors, not rejected processors.
    const onQueueError = (error: Error) => { reportError(error, { kind: "background", component: "job-queue", handled: true }); };
    this.runWorker.on("error", onQueueError);
    this.recurringWorker.on("error", onQueueError);
    this.runQueue.on("error", onQueueError);
    this.recurringQueue.on("error", onQueueError);
  }

  async shutdown(_deadlineMs = 30_000): Promise<void> {
    await observedAllSettled([this.runWorker?.close(), this.recurringWorker?.close()], "platform/engine/lib/job-runner/bullmq");
    await observedAllSettled([this.runQueue?.close(), this.recurringQueue?.close()], "platform/engine/lib/job-runner/bullmq");
    if (this.connection) {
      try {
        this.connection.disconnect();
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "platform/engine/lib/job-runner/bullmq");
        // best-effort
      }
      this.connection = null;
    }
    this.started = false;
  }

  async enqueueRun(runId: string): Promise<void> {
    if (!this.runQueue) throw new Error("BullMQJobRunner not started");
    const traceparent = diagnosticTraceparent();
    await this.runQueue.add(
      "run",
      { runId, ...(traceparent ? { traceparent } : {}) },
      {
        jobId: runId, // dedupe replays of the same runId
        attempts: 3,
        backoff: { type: "exponential", delay: BACKUP_RETRY_MS },
      },
    );
  }

  async scheduleRecurring(opts: {
    jobId: string;
    cronExpression: string;
    onTick: () => Promise<void>;
  }): Promise<void> {
    if (!this.recurringQueue) throw new Error("BullMQJobRunner not started");
    // Validate before replacing a working schedule or its callback.
    const pattern = parseCron(opts.cronExpression).toString();
    this.recurringCallbacks.set(opts.jobId, opts.onTick);

    // Remove any existing repeatable with the same jobId so cron edits
    // take effect. BullMQ stores repeatables under an opaque hashed key
    // and getRepeatableJobs() reports the job name, not the id (its `id`
    // is null/undefined), so match on the name — scheduleRecurring adds
    // the job under its jobId as the name.
    const repeatables = await this.recurringQueue.getRepeatableJobs();
    for (const r of repeatables) {
      if (r.name === opts.jobId) {
        await this.recurringQueue.removeRepeatableByKey(r.key);
      }
    }

    await this.recurringQueue.add(
      opts.jobId,
      { jobId: opts.jobId },
      {
        jobId: opts.jobId,
        repeat: { pattern },
        attempts: 1,
      },
    );
  }

  async removeRecurring(jobId: string): Promise<void> {
    this.recurringCallbacks.delete(jobId);
    if (!this.recurringQueue) return;
    const repeatables = await this.recurringQueue.getRepeatableJobs();
    for (const r of repeatables) {
      if (r.name === jobId) await this.recurringQueue.removeRepeatableByKey(r.key);
    }
  }

  describe(): string {
    return "bullmq (Redis)";
  }
}
