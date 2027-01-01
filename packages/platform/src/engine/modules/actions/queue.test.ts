import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@repo/core";
import { isPermanentQueueError, processPending, startLeaseRenewal } from "./queue";

describe("Actions queues", () => {
  it("bounds concurrent claims and handles every pending row once", async () => {
    const pending = [1, 2, 3, 4, 5, 6];
    let active = 0;
    let peak = 0;
    const handled: number[] = [];
    await processPending(pending, async (row) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      handled.push(row);
      active--;
    });
    expect(peak).toBe(4);
    expect(handled.sort()).toEqual(pending);
  });

  it("retries timeouts, throttling and server errors but stops on revoked access", () => {
    for (const status of [408, 429, 503])
      expect(isPermanentQueueError(new AppError("retry", status))).toBe(false);
    expect(isPermanentQueueError(new AppError("forbidden", 403))).toBe(true);
  });
});

describe("Actions lease renewal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains a single pending renewal before release and cancels the timer", async () => {
    let finish!: (renewed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const renew = vi.fn(() => pending);
    const released = vi.fn();
    const lease = startLeaseRenewal(renew, vi.fn(), 15_000);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(renew).toHaveBeenCalledOnce();
    const stopped = lease.stop().then(released);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(released).not.toHaveBeenCalled();
    lease.invalidate();
    finish(true);
    await stopped;
    expect(released).toHaveBeenCalledOnce();
    expect(lease.lost).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops renewing when the owner changes", async () => {
    const report = vi.fn();
    const renew = vi.fn().mockResolvedValueOnce({}).mockResolvedValue(undefined);
    const lease = startLeaseRenewal(renew, report);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lease.lost).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lease.lost).toBe(true);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
    await lease.stop();
  });

  it("reports a failed renewal once and never tries to reclaim the row", async () => {
    const error = new Error("connection closed");
    const report = vi.fn();
    const renew = vi.fn().mockRejectedValue(error);
    const lease = startLeaseRenewal(renew, report);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(lease.lost).toBe(true);
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
    expect(renew).toHaveBeenCalledOnce();
    await lease.stop();
  });
});
