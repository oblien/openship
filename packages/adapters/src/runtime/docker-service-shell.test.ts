import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { serviceShellCommand } from "./docker-exec-watchdog";

describe("Docker service shell lifetime", () => {
  it("preserves the original shell for unmanaged sessions", () => {
    expect(serviceShellCommand()).toEqual([
      "/bin/sh",
      "-lc",
      "exec $(command -v bash || echo /bin/sh)",
    ]);
  });

  it("rounds up to whole seconds and passes the deadline outside shell source", () => {
    const command = serviceShellCommand(60_001);
    expect(command.slice(3)).toEqual(["openship-service-terminal", "61"]);
    expect(command[2]).not.toContain("60001");
  });

  it("refuses an unbounded managed session if sleep is missing", () => {
    const [sh, , script, ...args] = serviceShellCommand(30_000);
    // Skip host login profiles and make only shell builtins available.
    const result = spawnSync(sh, ["-c", script, ...args], {
      env: { PATH: "/missing-tools" },
      encoding: "utf8",
      timeout: 2000,
    });
    expect(result.status).toBe(125);
    expect(result.stderr).toContain("require sleep");
  });

  it.each([NaN, Infinity, -1, 0, 0.1])("rejects an invalid cap %s", (ms) => {
    expect(() => serviceShellCommand(ms)).toThrow("Invalid service terminal lifetime");
  });
});
