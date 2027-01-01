/**
 * Bare `up --dry-run` must show the service unit a real install would write.
 *
 * startService resolves the ports, then bakes both values into the unit. The
 * preview used to hand preview() the flags the operator typed, so the Ports
 * section could say 4101 while the unit still said `--port 4100`, or said
 * nothing when no flags were given.
 *
 * OPENSHIP_HOME is a child of a private temp directory and must not exist after
 * the preview: a dry run that created ports.json would repoint status and doctor
 * at a port nothing is listening on. lib/paths reads OPENSHIP_HOME at import, so
 * the assignment stays above the dynamic imports.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const root = mkdtempSync(join(tmpdir(), "openship-bare-preview-"));
const HOME = join(root, "openship-home");
vi.stubEnv("OPENSHIP_HOME", HOME);

// Linux needs a service manager to render a unit. The child-process stub below
// also blocks the local host probe, so use the shared systemd host fixture.
vi.mock("@repo/adapters/host", async (importOriginal) => {
  const { profileFixture } = await import("../../../../packages/adapters/src/system/environment.fixtures");
  return {
    ...(await importOriginal<typeof import("@repo/adapters/host")>()),
    resolveLocalEnvironmentSync: () => profileFixture(),
  };
});

// Model a clean host. In particular, composePlan inspects existing Postgres
// volumes even in a preview. Never inspect the developer's Docker daemon.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (command: string, args: string[] = []) => ({
    status: 1,
    stdout: "",
    stderr: command === "docker" && args[0] === "volume" ? "No such volume" : "",
  }),
}));

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const { planUp, renderUpPlan } = await import("../../src/lib/up-plan");
const { PORTS_FILE } = await import("../../src/lib/ports");

let held: Server | undefined;

function flagPattern(flag: string, value: number): RegExp {
  return new RegExp(`${flag}(?:\\s+|</string>\\s*<string>)${value}(?!\\d)`);
}

async function occupy(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  held = server;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return address.port;
}

function expectNothingPersisted(): void {
  expect(existsSync(PORTS_FILE)).toBe(false);
  expect(existsSync(HOME)).toBe(false);
}

afterEach(async () => {
  const server = held;
  held = undefined;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(HOME, { recursive: true, force: true });
});

describe("bare service dry-run", () => {
  it("bakes both resolved ports into the unit when no port flags were typed", async () => {
    const plan = await planUp({ bare: true });
    const rendered = renderUpPlan(plan).replace(/\[[0-9;]*m/g, "");

    expect(plan.service?.content).toBeTruthy();
    expect(rendered).toContain(`API ${plan.ports.api}`);
    expect(rendered).toContain(`dashboard ${plan.ports.dashboard}`);
    expect(plan.service?.content).toMatch(flagPattern("--port", plan.ports.api));
    expect(plan.service?.content).toMatch(flagPattern("--dashboard-port", plan.ports.dashboard));
    expectNothingPersisted();
  }, 30_000);

  it("bakes the free port, not the occupied --port the operator typed", async () => {
    const occupied = await occupy();
    const plan = await planUp({ bare: true, port: String(occupied) });

    expect(plan.ports.preferred.api).toBe(occupied);
    expect(plan.ports.api).not.toBe(occupied);
    expect(plan.ports.switched.api).toBe(true);
    expect(plan.service?.content).toMatch(flagPattern("--port", plan.ports.api));
    expect(plan.service?.content).not.toMatch(flagPattern("--port", occupied));
    expect(plan.service?.content).toMatch(flagPattern("--dashboard-port", plan.ports.dashboard));
    expectNothingPersisted();
  }, 30_000);

  it("previews foreground without a service unit and without writing ports", async () => {
    const plan = await planUp({ foreground: true });

    expect(plan.mode).toBe("foreground");
    expect(plan.method).toBe("bare");
    expect(plan.service).toBeUndefined();
    expectNothingPersisted();
  }, 30_000);

  it("previews compose as a stack that uses the resolved ports, not a service unit", async () => {
    const plan = await planUp({ compose: true });
    const settings = new Map(plan.compose?.settings.map((row) => [row.key, row.value]));

    expect(plan.method).toBe("compose");
    expect(plan.service).toBeUndefined();
    expect(settings.get("API_PORT")).toBe(String(plan.ports.api));
    expect(settings.get("DASHBOARD_PORT")).toBe(String(plan.ports.dashboard));
    expectNothingPersisted();
  }, 30_000);
});
