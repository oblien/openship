import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  lsof: "",
  environments: new Map<number, string[]>(),
}));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: (command: string, args: string[]) => {
    if (command === "lsof") {
      // Like the real one: clients are listed unless only listeners are requested.
      const clients = args.includes("-sTCP:LISTEN") ? "" : "6200\n";
      return { status: 0, stdout: h.lsof + clients, stderr: "" };
    }
    if (command === "ps") {
      const environment = h.environments.get(Number(args.at(-1))) ?? [];
      return { status: 0, stdout: `node server.js ${environment.join(" ")}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  },
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: string, ...rest: []) => {
      const pid = /^\/proc\/(\d+)\/environ$/.exec(String(path))?.[1];
      if (!pid) return actual.readFileSync(path, ...rest);
      const environment = h.environments.get(Number(pid));
      if (!environment) throw new Error("EACCES");
      return `${environment.join("\0")}\0`;
    },
  };
});
vi.mock("../../src/lib/this-host", () => ({
  thisHost: () => ({ profile: { serviceManager: "none" } }),
}));

const home = mkdtempSync(join(tmpdir(), "openship home "));
vi.stubEnv("OPENSHIP_HOME", home);
writeFileSync(join(home, "ports.json"), JSON.stringify({ api: 7100 }));
const { stop } = await import("../../src/lib/service");

const LISTENER = 6100;
const platform = process.platform;
let kill: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.lsof = `${LISTENER}\n`;
  h.environments.clear();
  kill = vi.spyOn(process, "kill").mockReturnValue(true);
});
afterEach(() => {
  kill.mockRestore();
  Object.defineProperty(process, "platform", { value: platform });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe.each(["linux", "darwin"])("stop sweeps the saved ports on %s", (os) => {
  beforeEach(() => void Object.defineProperty(process, "platform", { value: os }));

  it("kills only its own orphan, not a connected client", () => {
    h.environments.set(LISTENER, ["A=1", `OPENSHIP_INSTANCE_LOG=${home}/logs/instance.log`, "B=2"]);
    expect(stop().detail).not.toContain("7100");
    expect(kill.mock.calls).toEqual([[LISTENER, "SIGKILL"]]);
  });

  it.each([
    ["an unrelated program", ["HOME=/root"]],
    ["another install", [`OPENSHIP_INSTANCE_LOG=${home}-dev/logs/instance.log`]],
    ["a program with this install on its PATH", [`PATH=${home}/bin:/usr/bin`]],
    ["an unreadable process", undefined],
  ])("leaves %s running and reports the port", (_name, environment) => {
    if (environment) h.environments.set(LISTENER, environment);
    expect(stop().detail).toContain("Port 7100 is still in use");
    expect(kill).not.toHaveBeenCalled();
  });

  it("ignores BusyBox output, which lists every open file", () => {
    h.lsof = "197\t/bin/busybox\t0\t/dev/null\n198\t/usr/bin/python3\t3\t/tmp/x\n";
    stop();
    expect(kill).not.toHaveBeenCalled();
  });
});
