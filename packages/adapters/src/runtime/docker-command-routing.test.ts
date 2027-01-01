import { Readable } from "node:stream";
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
    await runtime.tagImage("sample:v1", "registry.example:5000/team/app");
    if (kind === "socket" || kind === "tcp") {
      expect(exec).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledOnce();
      expect(tag).toHaveBeenCalledWith({ repo: "sample", tag: "v2" });
      expect(tag).toHaveBeenLastCalledWith({ repo: "registry.example:5000/team/app" });
    } else {
      expect(exec).toHaveBeenCalledTimes(3);
      expect(inspect).not.toHaveBeenCalled();
      expect(tag).not.toHaveBeenCalled();
    }
  });

  it("exports through the SSH command stream and checks the exit code separately", async () => {
    const stdout = Readable.from([Buffer.from("image")]);
    const rawExec = vi.fn(async () => ({ stdout, stderr: Readable.from([]), onClose: Promise.resolve(7) }));
    const runtime: DockerRuntime = Object.assign(Object.create(DockerRuntime.prototype), {
      transport: { kind: "ssh" },
      connectionOptions: { executor: { rawExec } },
    });
    const saved = await runtime.saveImage("sample:v1");
    expect(saved.stdout).toBe(stdout);
    await expect(saved.awaitExit).resolves.toMatchObject({ code: 7 });
    expect(rawExec).toHaveBeenCalledOnce();
  });

  it.each(["ssh", "cloud"] as const)("uses the final loaded reference and checks failures on %s", async kind => {
    const execWithInput = vi.fn()
      .mockResolvedValueOnce({ code: 0, stdout: "Loaded image: old:v1\nLoaded image ID: sha256:new" })
      .mockResolvedValueOnce({ code: 1, stderr: "load failed" });
    const runtime: DockerRuntime = Object.assign(Object.create(DockerRuntime.prototype), {
      transport: { kind },
      connectionOptions: { executor: { execWithInput } },
    });
    await expect(runtime.loadImage(Readable.from([]))).resolves.toBe("sha256:new");
    await expect(runtime.loadImage(Readable.from([]))).rejects.toThrow("load failed");
  });
});
