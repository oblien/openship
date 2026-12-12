import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import { recoverRenderer } from "../src/main/renderer-recovery";

const prompt = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox: prompt } }));
beforeEach(() => prompt.mockReset());

function fixture() {
  const events = new EventEmitter();
  const close = vi.fn();
  const reopen = vi.fn();
  const report = vi.fn();
  const current = vi.fn(() => true);
  recoverRenderer({ webContents: events, close, isDestroyed: () => false } as unknown as BrowserWindow,
    current, reopen, report);
  const exit = (reason = "crashed") => events.emit("render-process-gone", {}, { reason, exitCode: 1 });
  return { close, reopen, report, current, exit };
}

it.each([0, 1])("honors a repeated crash decision once (%i)", async (response) => {
  const f = fixture();
  const decision = Promise.withResolvers<{ response: number }>();
  prompt.mockReturnValue(decision.promise);
  f.exit();
  expect(f.reopen).toHaveBeenCalledTimes(1);
  f.exit("oom");
  f.exit("killed");
  expect(prompt).toHaveBeenCalledTimes(1);
  decision.resolve({ response });
  await decision.promise;
  expect(f.reopen).toHaveBeenCalledTimes(response === 0 ? 2 : 1);
  expect(f.close).toHaveBeenCalledTimes(response === 0 ? 0 : 1);
});

it("ignores a late prompt answer during shutdown and leaves clean exits alone", async () => {
  const f = fixture();
  f.exit("clean-exit");
  expect(f.report).not.toHaveBeenCalled();
  const decision = Promise.withResolvers<{ response: number }>();
  prompt.mockReturnValue(decision.promise);
  f.exit();
  f.exit();
  f.current.mockReturnValue(false);
  decision.resolve({ response: 0 });
  await decision.promise;
  f.exit();
  expect(f.reopen).toHaveBeenCalledTimes(1);
  expect(f.close).not.toHaveBeenCalled();
});
