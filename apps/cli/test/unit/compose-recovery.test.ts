import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ docker: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync: h.docker }));
vi.mock("../../src/lib/output", () => ({ info: vi.fn() }));
vi.mock("../../src/lib/paths", () => ({ OS_DIR: mkdtempSync(join(tmpdir(), "compose-recovery-")) }));

import { OS_DIR } from "../../src/lib/paths";
import { COMPOSE_DIR, COMPOSE_ENV_FILE, COMPOSE_FILE } from "../../src/lib/compose-env";
import { recoverInterruptedUpdate, withUpdateRecovery } from "../../src/lib/compose-recovery";

if (!OS_DIR.startsWith(join(tmpdir(), "compose-recovery-"))) throw new Error("Missing test home");
const id = "a".repeat(64);
const image = "sha256:" + "b".repeat(64);
const temporary = "c".repeat(64);
const checkpoint = join(COMPOSE_DIR, ".update-recovery.json");
const config = "OPENSHIP_VERSION=2.0.0\nBETTER_AUTH_SECRET=unchanged\n";
const created = "0001-01-01T00:00:00Z";
const api = [id, "/openship-api-1", "api", image, "test/openship-api:2.0.0", "running", "2026-01-01T00:00:00Z", "", COMPOSE_FILE];
const unused = [temporary, "/" + id.slice(0, 12) + "_openship-api-1", "api", image, "test/openship-api:2.1.0", "created", created, "api-1", COMPOSE_FILE];
const rollback = vi.fn(() => true);
let inventory: string[][];
function mutations() {
  return h.docker.mock.calls.map(([, args]) => args).filter(([verb]) => ["start", "rm"].includes(verb));
}

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(COMPOSE_DIR, { force: true, recursive: true });
  mkdirSync(COMPOSE_DIR, { recursive: true });
  writeFileSync(COMPOSE_ENV_FILE, config);
  writeFileSync(COMPOSE_FILE, "previous");
  inventory = [[...api]];
  h.docker.mockImplementation((_bin, [verb, ...args]) => {
    const stdout = verb === "ps" ? inventory.map(row => row[0]).join("\n") :
      verb === "inspect" && args.includes("--type") ? inventory.map(row => row.join("\t")).join("\n") : "healthy";
    return { status: 0, stdout };
  });
});
afterAll(() => rmSync(OS_DIR, { recursive: true, force: true }));

describe("Compose update recovery", () => {
  it("recovers only the stopped original and drops only its never-started replacement", async () => {
    inventory[0][5] = "exited";
    inventory.push(unused, [temporary, "/cache", "redis", ...unused.slice(3)]);
    expect(await recoverInterruptedUpdate("openship", rollback)).toBe(true);
    expect(mutations()).toEqual([["start", id], ["rm", temporary]]);
    expect(rollback).not.toHaveBeenCalled();
  });

  it("repairs the saved tag when the old updater wrote the target before cutover", async () => {
    inventory.push(unused);
    for (const name of ["dashboard", "edge"]) {
      inventory.push([id, "/openship-" + name, name, image, "test/openship-" + name + ":2.0.0", ...api.slice(5)]);
    }
    writeFileSync(COMPOSE_ENV_FILE, config.replace("2.0.0", "2.1.0"));
    await recoverInterruptedUpdate("openship", rollback);
    expect(mutations()).toEqual([["rm", temporary]]);
    expect(readFileSync(COMPOSE_ENV_FILE, "utf8")).toBe(config);
  });

  it("does nothing to other stacks, unrelated services, or a healthy installation", async () => {
    inventory.push([...unused.slice(0, -1), "/different/compose.yml"]);
    expect(await recoverInterruptedUpdate("openship", rollback)).toBe(false);
    expect(mutations()).toEqual([]);
  });

  it.each([[1, "/not-a-replacement"], [5, "running"], [6, "2026-01-01T00:00:00Z"]] as const)(
    "refuses ambiguous duplicates (field %i)", async (index, value) => {
      const other = [...unused];
      other[index] = value;
      inventory.push(other);
      await expect(recoverInterruptedUpdate("openship", rollback)).rejects.toThrow("Ambiguous");
      expect(mutations()).toEqual([]);
    },
  );

  it("restores files after a failed pull without restarting any services", async () => {
    await withUpdateRecovery("openship", async () => {
      expect(statSync(checkpoint).mode & 0o777).toBe(0o600);
      writeFileSync(COMPOSE_ENV_FILE, "new");
      writeFileSync(COMPOSE_FILE, "candidate");
      return { ok: false };
    }, rollback);
    expect(rollback).not.toHaveBeenCalled();
    expect(readFileSync(COMPOSE_ENV_FILE, "utf8")).toBe(config);
    expect(readFileSync(COMPOSE_FILE, "utf8")).toBe("previous");
    expect(existsSync(checkpoint)).toBe(false);
  });

  it("pins the original image ID and retains a failed rollback for offline recovery", async () => {
    await expect(withUpdateRecovery("openship", async (cutover) => {
      cutover();
      throw new Error("start failed");
    }, (file, build, services) => {
      expect(build).toBe(false);
      expect(services).toEqual(["api"]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ services: { api: { image } } });
      return false;
    })).rejects.toThrow("checkpoint was retained");
    expect(existsSync(checkpoint)).toBe(true);
    await expect(recoverInterruptedUpdate("other", rollback)).rejects.toThrow("mismatched");
    expect(await recoverInterruptedUpdate("openship", rollback)).toBe(true);
    expect(rollback).toHaveBeenCalledOnce();
    expect(existsSync(checkpoint)).toBe(false);
  });

  it("leaves the replacement in place if the previous API fails its health check", async () => {
    inventory[0][5] = "exited";
    inventory.push(unused);
    h.docker.mockReturnValueOnce({ status: 0, stdout: id + "\n" + temporary })
      .mockReturnValueOnce({ status: 0, stdout: inventory.map(row => row.join("\t")).join("\n") })
      .mockReturnValueOnce({ status: 0, stdout: id })
      .mockReturnValueOnce({ status: 0, stdout: "unhealthy" });
    await expect(recoverInterruptedUpdate("openship", rollback)).rejects.toThrow("did not become ready");
    expect(mutations()).toEqual([["start", id]]);
  });

  it("refuses concurrent updates and commits the new files after readiness", async () => {
    await withUpdateRecovery("openship", async (cutover) => {
      await expect(recoverInterruptedUpdate("openship", rollback)).rejects.toThrow("already running");
      cutover();
      writeFileSync(COMPOSE_ENV_FILE, "new");
      return { ok: true };
    }, rollback);
    expect(readFileSync(COMPOSE_ENV_FILE, "utf8")).toBe("new");
    expect(existsSync(checkpoint)).toBe(false);
    expect(rollback).not.toHaveBeenCalled();
  });
});
