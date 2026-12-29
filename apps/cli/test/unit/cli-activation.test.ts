import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/node-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/node-runtime")>(),
  ensureNodeRuntime: runtime,
  supportsManagedRuntime: () => true,
}));

// A real tarball, loopback download, shell launcher and two different Node paths.
// Only the Node distribution download is replaced, so no external account or service is needed.
describe.skipIf(process.platform === "win32")("managed CLI activation", () => {
  let home: string;
  let current: string;
  let launcher: string;
  let server: Server;
  let asset: Buffer;
  let checksum: string;
  let privateNode: string;
  const log = vi.fn();

  function release(version: string) {
    const source = join(home, "fixture");
    mkdirSync(join(source, "dist"), { recursive: true });
    writeFileSync(join(source, "dist/index.js"),
      `console.log(process.argv[2] === "--version" ? ${JSON.stringify(version)} : process.env.TEST_NODE || "system")`);
    asset = execFileSync("tar", ["-czf", "-", "-C", source, "dist"]);
    checksum = createHash("sha256").update(asset).digest("hex");
  }

  beforeEach(async () => {
    vi.resetModules();
    home = mkdtempSync(join(tmpdir(), "openship pair-"));
    current = join(home, "cli/current");
    launcher = join(home, "bin/openship");
    privateNode = join(home, "runtime/node-v24.24.0-test-x64/bin/node");
    mkdirSync(join(privateNode, ".."), { recursive: true });
    writeFileSync(privateNode, '#!/bin/sh\nexport TEST_NODE=private\nexec node "$@"\n', { mode: 0o755 });
    runtime.mockReset().mockResolvedValue({ node: "node", source: "system" });
    server = createServer((req, res) => res.end(req.url?.endsWith(".sha256") ? checksum : asset));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("OPENSHIP_HOME", home);
    vi.stubEnv("OPENSHIP_CLI_ASSET_URL", "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/cli");
    release("2.1.2");
    const { installCliRelease } = await import("../../src/lib/cli-activation");
    await installCliRelease("v2.1.2", log);
    release("2.1.3");
  });

  afterEach(() => {
    server.close();
    server.closeAllConnections();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  const run = (...args: string[]) => execFileSync(launcher, args, { encoding: "utf8" }).trim();

  it("keeps the old pair on bad checksums and runtime download failures, then activates both on retry", async () => {
    const { installCliRelease } = await import("../../src/lib/cli-activation");
    const good = checksum;
    checksum = "0".repeat(64);
    await expect(installCliRelease("v2.1.3", log)).rejects.toThrow(/checksum mismatch/);
    expect(run("--version")).toBe("2.1.2");
    checksum = good;
    runtime.mockRejectedValueOnce(new Error("offline"));
    await expect(installCliRelease("v2.1.3", log)).rejects.toThrow("offline");
    expect(readlinkSync(current)).toBe("v2.1.2");
    expect(run()).toBe("system");
    runtime.mockResolvedValue({ node: privateNode, source: "vendored" });
    await installCliRelease("v2.1.3", log);
    expect(run("--version")).toBe("2.1.3");
    expect(run()).toBe("private");
    expect(readFileSync(join(home, "cli/v2.1.2/.runtime"), "utf8")).toBe("system\n");
  });

  it("refuses a wrong version or unsafe tag before activation", async () => {
    const { installCliRelease } = await import("../../src/lib/cli-activation");
    await expect(installCliRelease("../bin", log)).rejects.toThrow(/Invalid CLI release tag/);
    await expect(installCliRelease("v2.1.4", log)).rejects.toThrow(/version does not match/);
    expect(run("--version")).toBe("2.1.2");
    release("2.1.4");
    await installCliRelease("v2.1.4", log);
    expect(run("--version")).toBe("2.1.4");
  });

  it("leaves the previous selection intact on a failed rename and reclaims a dead updater lock", async () => {
    const { installCliRelease } = await import("../../src/lib/cli-activation");
    const files = await import("../../src/lib/update-files");
    const pid = join(home, "cli/.update.pid");
    writeFileSync(pid, String(process.pid));
    await expect(installCliRelease("v2.1.3", log)).rejects.toThrow(/already running/);
    writeFileSync(pid, "2147483647");
    vi.spyOn(files, "atomicLink").mockImplementationOnce(() => { throw new Error("rename failed"); });
    await expect(installCliRelease("v2.1.3", log)).rejects.toThrow(/rename failed/);
    expect(run("--version")).toBe("2.1.2");
    expect(existsSync(pid)).toBe(false);
    await installCliRelease("v2.1.3", log);
    expect(run("--version")).toBe("2.1.3");
  });

  it("repairs the 2.1.2 handoff without fetching another payload", async () => {
    const { repairCliRuntime } = await import("../../src/lib/cli-activation");
    const { readCliInstall } = await import("../../src/lib/cli-install");
    // The previous updater already switched the release and wrote a Node 22 launcher.
    rmSync(current);
    const dir = join(home, "cli/v2.1.3");
    mkdirSync(dir);
    execFileSync("tar", ["-xzf", "-", "-C", dir], { input: asset });
    writeFileSync(join(dir, ".extracted"), "");
    symlinkSync("v2.1.3", current);
    writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/../cli/current/dist/index.js" "$@"\n');
    const install = { ...readCliInstall()!, tag: "v2.1.3" };
    expect(run()).toBe("system");
    runtime.mockResolvedValue({ node: privateNode, source: "vendored" });
    expect(await repairCliRuntime(install, install.tag, log)).toBe(true);
    expect(run()).toBe("private");
    expect(await repairCliRuntime(readCliInstall()!, install.tag, log)).toBe(false);
  });
});
