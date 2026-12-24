import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const h = vi.hoisted(() => ({
  source: vi.fn(), install: vi.fn(), method: vi.fn(), latest: vi.fn(),
  recover: vi.fn(), compose: vi.fn(), spawn: vi.fn(), payload: vi.fn(), repair: vi.fn(), shortSha: vi.fn(), remoteSha: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawnSync: h.spawn }));
vi.mock("../../src/lib/compose", () => ({ readInstallMethod: h.method, composeUpdate: h.compose, recoverComposeUpdate: h.recover }));
vi.mock("../../src/lib/github-releases", () => ({ resolveLatestTag: h.latest }));
vi.mock("../../src/lib/cli-install", () => ({ readCliInstall: h.install, writeCliInstall: vi.fn() }));
vi.mock("../../src/lib/cli-activation", () => ({ installCliRelease: h.payload, repairCliRuntime: h.repair }));
vi.mock("../../src/lib/source-install", () => ({ readSourceInstall: h.source, remoteSha: h.remoteSha, rebuildFromSource: vi.fn(async () => "new-sha") }));
vi.mock("../../src/lib/from-source", () => ({ shortSha: h.shortSha }));
vi.mock("../../src/lib/service", () => ({ restart: vi.fn(), selfInvocation: () => ({ runtime: "node", args: ["cli.js"] }) }));
vi.mock("../../src/lib/output", () => ({ isJsonMode: () => true, printJson: vi.fn(), err: vi.fn(), info: vi.fn(), ok: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.stubGlobal("__CLI_VERSION__", "0.9.11");
  vi.stubEnv("OPENSHIP_UPDATE_REEXEC", "");
  vi.stubEnv("OPENSHIP_UPDATE_WORKER", "1");
  process.exitCode = 0;
  h.source.mockReturnValue(null);
  h.install.mockReturnValue(null);
  h.method.mockReturnValue("compose");
  h.latest.mockResolvedValue("v0.9.11");
  h.compose.mockResolvedValue({ applied: true });
  h.shortSha.mockReturnValue("current");
  h.remoteSha.mockReturnValue("current");
});
afterEach(() => { process.exitCode = 0; vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
async function update(args: string[] = []) {
  const { updateCommand } = await import("../../src/commands/update");
  await new Command().addCommand(updateCommand).parseAsync(["node", "openship", "update", ...args]);
}
function distribution(method: string) {
  if (method === "tarball") h.install.mockReturnValue({ method: "tarball", tag: "v0.9.11", launcher: "/opt/openship", runtime: "system" });
  if (method === "source") h.source.mockReturnValue({ dir: "/src", repo: "repo", ref: "main" });
}

describe.each(["tarball", "npm", "source"])("%s update recovery", method => {
  it("reconciles the Compose stack when its CLI is already current", async () => {
    distribution(method);
    await update();
    expect(h.compose).toHaveBeenCalledOnce();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.payload).not.toHaveBeenCalled();
  });
  it("leaves --check read-only", async () => {
    distribution(method);
    await update(["--check"]);
    expect(h.compose).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it("propagates an unsuccessful reconciliation to the exit status", async () => {
    distribution(method);
    h.compose.mockResolvedValue({ applied: false });
    await update();
    expect(process.exitCode).toBe(1);
  });
  it("does not start an uninstalled/bare Compose stack", async () => {
    distribution(method);
    h.method.mockReturnValue(null);
    await update();
    expect(h.compose).not.toHaveBeenCalled();
  });
});
describe.each(["tarball", "npm", "source"])("%s update child failure", method => {
  it("reports a signaled reconciliation child as failure", async () => {
    distribution(method);
    h.latest.mockResolvedValue("v0.9.12");
    h.remoteSha.mockReturnValue("new-sha");
    h.spawn.mockImplementation((_command, args) => args.includes("--apply-only")
      ? { status: null, signal: "SIGTERM" }
      : { status: 0 });
    await update(["--via", "npm"]);
    expect(h.spawn).toHaveBeenCalledWith("node", ["cli.js", "--json", "update", "--apply-only"], expect.any(Object));
    expect(process.exitCode).toBe(1);
    expect(h.compose).not.toHaveBeenCalled();
  });
});

describe("offline recovery", () => {
  it("does not apply or restart after staging fails", async () => {
    distribution("tarball");
    h.latest.mockResolvedValue("v0.9.12");
    h.payload.mockRejectedValueOnce(new Error("Node download offline"));
    await update();
    expect(process.exitCode).toBe(1);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.compose).not.toHaveBeenCalled();
  });

  it("repairs an old updater's handoff before restarting the service", async () => {
    distribution("tarball");
    vi.stubEnv("OPENSHIP_UPDATE_WORKER", "");
    h.method.mockReturnValue("bare");
    const { restart } = await import("../../src/lib/service");
    vi.mocked(restart).mockReturnValue({ restarted: true } as ReturnType<typeof restart>);
    await update(["--apply-only"]);
    expect(h.repair).toHaveBeenCalledBefore(vi.mocked(restart));
    expect(h.latest).not.toHaveBeenCalled();
  });

  it("does not mutate the runtime from a check or an offline recovery", async () => {
    distribution("tarball");
    await update(["--check"]);
    await update(["--recover"]);
    expect(h.repair).not.toHaveBeenCalled();
  });

  it("does not resolve a release, download a payload or apply a new version", async () => {
    h.recover.mockResolvedValue(true);
    await update(["--recover"]);
    expect(h.recover).toHaveBeenCalledOnce();
    expect(h.latest).not.toHaveBeenCalled();
    expect(h.payload).not.toHaveBeenCalled();
    expect(h.compose).not.toHaveBeenCalled();
  });

  it("refuses a bare installation without touching its service", async () => {
    h.method.mockReturnValue("bare");
    await expect(update(["--recover"])).rejects.toThrow("existing Compose installation");
    expect(h.recover).not.toHaveBeenCalled();
  });
});
