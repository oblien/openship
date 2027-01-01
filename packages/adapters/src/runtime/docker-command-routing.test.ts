import { describe, expect, it, vi } from "vitest";
import { DockerRuntime } from "./docker";

describe("Docker host commands", () => {
  it.each(["socket", "tcp", "ssh", "cloud"] as const)("routes image operations over %s", async (kind) => {
    const exec = vi.fn(async () => "yes");
    const inspect = vi.fn();
    const tag = vi.fn();
    const runtime: DockerRuntime = Object.assign(Object.create(DockerRuntime.prototype), {
      transport: { kind },
      connectionOptions: { executor: { exec } },
      _docker: { getImage: () => ({ inspect, tag }) },
    });

    await expect(runtime.imageExistsLocally("sample:v1")).resolves.toBe(true);
    await runtime.tagImage("sample:v1", "sample:v2");
    if (kind === "socket" || kind === "tcp") {
      expect(exec).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledOnce();
      expect(tag).toHaveBeenCalledWith({ repo: "sample", tag: "v2" });
    } else {
      expect(exec).toHaveBeenCalledTimes(2);
      expect(inspect).not.toHaveBeenCalled();
      expect(tag).not.toHaveBeenCalled();
    }
  });
});
