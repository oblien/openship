import { afterEach, expect, it, vi } from "vitest";
import type { BackupRestore } from "@repo/db";
import { presentRestoreProgress, restoreProgress } from "./progress";

afterEach(() => { vi.useRealTimers(); });

it("coalesces streaming samples, estimates a fresh ETA and drops it on stalls and replay", async () => {
  vi.useFakeTimers();
  const row = { status: "applying", meta: { destructive: true } } as unknown as BackupRestore;
  const persist = vi.fn(async sample => { row.meta!._byteProgress = sample; });
  const record = restoreProgress("applying", 1000, persist);
  record(100);
  await vi.advanceTimersByTimeAsync(500);
  record(140);
  await vi.advanceTimersByTimeAsync(500);
  record(200);
  await vi.advanceTimersByTimeAsync(0);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(presentRestoreProgress(row)).toEqual({
    meta: { destructive: true },
    progress: { phase: "applying", totalBytes: 1000, bytesProcessed: 200, percent: 20, etaSeconds: 8 },
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(presentRestoreProgress(row).progress).not.toHaveProperty("etaSeconds");
  record(800);
  await vi.advanceTimersByTimeAsync(0);
  expect(presentRestoreProgress(row).progress).not.toHaveProperty("etaSeconds");
  record(1000);
  await vi.advanceTimersByTimeAsync(0);
  expect(presentRestoreProgress(row).progress).toEqual({
    phase: "applying", totalBytes: 1000, bytesProcessed: 1000, percent: 100,
  });
  expect(presentRestoreProgress({ ...row, status: "succeeded" })).toEqual({ meta: { destructive: true } });
  expect(presentRestoreProgress({ ...row, cancelRequested: true })).toEqual({ meta: { destructive: true } });
});

it("keeps only the latest sample behind slow storage", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const persist = vi.fn(() => gate);
  const record = restoreProgress("preparing", 512, persist);
  for (const n of [1, 2, 4, 8, 512]) {
    record(n);
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(persist).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: 512 }));
});
