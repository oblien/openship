import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildInContainerExecCmd, serviceShellCommand } from "./docker-exec-watchdog";

describe("Docker service shell lifetime", () => {
  it("preserves the original shell for unmanaged sessions", () => {
    expect(serviceShellCommand()).toEqual([
      "/bin/sh",
      "-lc",
      "exec $(command -v bash || echo /bin/sh)",
    ]);
  });

  it("ships the same script for both modes (refresh with bun run embed:watchdog)", () => {
    const source = readFileSync(
      new URL("./docker-exec-watchdog.sh", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(serviceShellCommand(1000)[4]).toBe(source);
    expect(buildInContainerExecCmd("true", 1000)[2]).toBe(source);
  });

  it("rounds up to whole seconds and passes the deadline outside shell source", () => {
    const command = serviceShellCommand(60_001);
    expect(command[3]).toBe("openship-service-terminal");
    expect(command.at(-1)).toBe("61");
    expect(command.slice(0, -1)).toEqual(serviceShellCommand(1000).slice(0, -1));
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
