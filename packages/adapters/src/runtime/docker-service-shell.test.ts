import Dockerode from "dockerode";
import { describe, expect, it, vi } from "vitest";
import { DockerRuntime, serviceShellCommand } from "./docker";

describe("Docker service shell lifetime", () => {
  it("preserves the original shell for unmanaged sessions", () => {
    expect(serviceShellCommand()).toEqual(["/bin/sh", "-lc", "exec $(command -v bash || echo /bin/sh)"]);
  });

  it("rounds up to whole seconds and passes the deadline outside shell source", () => {
    const command = serviceShellCommand(60_001);
    expect(command.slice(3)).toEqual(["openship-service-terminal", "61"]);
    expect(command[2]).toContain('timeout -s HUP "$1"');
    expect(command[2]).toContain("TMOUT");
  });

  it.each([NaN, Infinity, -1, 0, 0.1])("rejects an invalid cap %s", (ms) => {
    expect(() => serviceShellCommand(ms)).toThrow("Invalid service terminal lifetime");
  });
});

describe.runIf(process.env.RUN_DOCKER_E2E === "1")("managed Docker terminal disconnect", () => {
  it("expires the detached exec, preserving the workload and another shell", async () => {
    const socketPath = process.env.DOCKER_HOST?.replace(/^unix:\/\//, "") ?? "/var/run/docker.sock";
    const docker = new Dockerode({ socketPath });
    const runtime = await DockerRuntime.create({ dockerSocketPath: socketPath });
    const container = await docker.createContainer({
      Image: "busybox:1.37-musl",
      Cmd: ["/bin/sleep", "60"],
      NetworkDisabled: true,
      Labels: { "openship.test": "service-terminal-expiry" },
      HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"] },
    });
    try {
      await container.start();
      const before = await container.inspect();
      const other = await runtime.openServiceShell(container.id, { hardCapMs: 30_000 });
      const remaining = (await container.inspect()).ExecIDs;
      expect(remaining).toHaveLength(1);
      const shell = await runtime.openServiceShell(container.id, { hardCapMs: 4_000 });
      let output = "";
      shell.stdout.on("data", chunk => { output += chunk.toString(); });
      shell.stdin.write("printf '%s%s\\n' still -interactive\r");
      await vi.waitFor(() => expect(output).toContain("still-interactive"), { timeout: 2500 });
      expect((await container.inspect()).ExecIDs).toHaveLength(2);
      shell.close();
      await vi.waitFor(async () => expect((await container.inspect()).ExecIDs).toEqual(remaining),
        { interval: 200, timeout: 10_000 });
      const after = await container.inspect();
      expect(after.State.Running).toBe(true);
      expect(after.State.StartedAt).toBe(before.State.StartedAt);
      expect(after.RestartCount).toBe(before.RestartCount);
      other.stdin.write("exit\r");
      await vi.waitFor(async () => expect((await container.inspect()).ExecIDs ?? []).toHaveLength(0),
        { interval: 150, timeout: 4000 });
    } finally {
      await container.remove({ force: true, v: true });
      await runtime.dispose();
    }
  });
});
