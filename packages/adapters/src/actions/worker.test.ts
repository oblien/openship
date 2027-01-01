import { expect, it, vi } from "vitest";
import type { CommandExecutor } from "../types";
import { ActionsWorker } from "./worker";

it("checks the admission ID before sending any decision to the runner", async () => {
  const exec = vi.fn();
  const worker = new ActionsWorker({ exec } as unknown as CommandExecutor, "/assets");
  const id = "a".repeat(64);
  await expect(worker.admitGitHub("/worker", "/job", "invalid", false)).rejects.toThrow(
    "Invalid GitHub admission identity",
  );
  expect(exec).not.toHaveBeenCalled();
  await worker.admitGitHub("/worker", "/job", id, false);
  expect(exec).toHaveBeenCalledOnce();
  expect(exec.mock.calls[0]?.[0]).toContain("github-admit");
  expect(exec.mock.calls[0]?.[0]).toContain(id);
  expect(exec.mock.calls[0]?.[0]).toMatch(/ deny$/);
});
