import { afterEach, expect, it, vi } from "vitest";
import {
  beginMonitoringShutdown,
  __resetMonitoringShutdown,
  fleetPoll,
} from "@repo/platform/engine/modules/monitoring/poll-lifecycle";

afterEach(__resetMonitoringShutdown);

it("prevents a backlog of observation ticks and releases the gate on failure", async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const read = vi.fn(async () => {
    await waiting;
    return { samples: 4 };
  });
  const run = fleetPoll(read);
  const first = run();
  const ticks = await Promise.all(Array.from({ length: 100 }, () => run()));
  expect(ticks.every(summary => summary && summary.skipped === "previous poll in progress")).toBe(true);
  expect(read).toHaveBeenCalledOnce();
  expect(await fleetPoll(async () => ({ other: true }))()).toEqual({ other: true });
  release();
  expect(await first).toEqual({ samples: 4 });
  read.mockRejectedValueOnce(new Error("offline"));
  await expect(run()).rejects.toThrow("offline");
  expect(await run()).toEqual({ samples: 4 });
});

it("marks interrupted work and refuses to start new polling during shutdown", async () => {
  const read = vi.fn(async () => {
    beginMonitoringShutdown();
    return { samples: 1 };
  });
  const run = fleetPoll(read);
  expect(await run()).toEqual({ samples: 1, interrupted: 1 });
  expect(await run()).toEqual({ skipped: "controller stopping" });
  expect(read).toHaveBeenCalledOnce();
});
