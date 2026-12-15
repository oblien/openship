import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";

import {
  DEFAULT_API_PORT,
  DEFAULT_DASHBOARD_PORT,
  findPortNear,
  getFreePort,
  isPortFree,
  resolvePortPair,
  waitPortFree,
} from "./ports";

/**
 * The resolver both launchers share. Two behaviours matter more than the happy
 * path:
 *
 *  - what must NOT move. A running install HOLDS its own ports, so "busy" alone
 *    can't mean "take another one" — otherwise every re-run walks the box to a new
 *    origin, logging everyone out (cookies are bound to `localhost:<port>`).
 *  - the no-`defaults` mode. The desktop app must never land on 4000/3001, where a
 *    dev server lives, so it passes no defaults and expects free ports.
 */

const held: Server[] = [];

/** Occupy a port the way a foreign process would, for one test. */
function occupy(port: number, host = "127.0.0.1"): Promise<void> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(port, host, () => {
      held.push(srv);
      resolve();
    });
  });
}

/** Two adjacent free ports, so "steps to the neighbour" is a real assertion. */
async function freePair(): Promise<{ port: number; next: number }> {
  for (let i = 0; i < 50; i++) {
    const port = await getFreePort();
    if (await isPortFree(port + 1)) return { port, next: port + 1 };
  }
  throw new Error("no adjacent free ports available");
}

/** A free port clear of `exclude` — the resolver also steers a moved service away
 *  from the sibling's preference, which would otherwise skew these assertions. */
async function freePortAway(exclude: number[]): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = await getFreePort();
    if (!exclude.some((p) => Math.abs(p - port) <= 1)) return port;
  }
  throw new Error("no free port clear of the excluded range");
}

afterEach(async () => {
  await Promise.all(held.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A port the resolver may return or persist. 0 and anything past 65535 are not. */
function expectUsablePort(port: number) {
  expect(Number.isInteger(port)).toBe(true);
  expect(port).toBeGreaterThanOrEqual(1);
  expect(port).toBeLessThanOrEqual(65535);
}

describe("resolvePortPair", () => {
  it("keeps a free preference (a stable origin is what keeps you logged in)", async () => {
    const api = await getFreePort();
    const dashboard = await freePortAway([api]);

    const r = await resolvePortPair({ api, dashboard });

    expect(r).toMatchObject({ api, dashboard, switched: { api: false, dashboard: false } });
  });

  it("moves off an occupied preference to the nearest neighbour", async () => {
    // Neighbour, not an OS-assigned ephemeral port: a moved port is operator-facing
    // on a server install (browsed, firewalled, written into a proxy config).
    const { port, next } = await freePair();
    await occupy(port);

    const r = await resolvePortPair({ api: port, dashboard: await freePortAway([port, next]) });

    expect(r.api).toBe(next);
    expect(r.switched.api).toBe(true);
    expect(r.preferred.api).toBe(port);
  });

  it("keeps a busy port that OUR OWN install holds", async () => {
    // The compose re-run: the api container is on this port right now and `up -d`
    // recreates it there. Treating that as occupied is what moved the install.
    const { port } = await freePair();
    await occupy(port);

    const r = await resolvePortPair({
      api: port,
      dashboard: await freePortAway([port]),
      reclaimable: [port],
    });

    expect(r.api).toBe(port);
    expect(r.switched.api).toBe(false);
  });

  it("never lands a moved service on a port our stack holds for another one", async () => {
    const { port, next } = await freePair();
    await occupy(port);
    await occupy(next);

    const r = await resolvePortPair({ api: port, dashboard: next, reclaimable: [next] });

    expect(r.dashboard).toBe(next);
    expect(r.api).not.toBe(next);
  });

  it("ranks explicit over the install's config over the remembered pair", async () => {
    const explicit = await getFreePort();

    expect(
      (
        await resolvePortPair({
          api: explicit,
          previous: { api: 4321 },
          stored: { api: 4322 },
          dashboard: await freePortAway([explicit]),
        })
      ).api,
    ).toBe(explicit);

    const configured = await getFreePort();
    expect(
      (await resolvePortPair({ previous: { api: configured }, stored: { api: 4322 } })).api,
    ).toBe(configured);
  });

  it("falls back to the caller's defaults when nothing else applies", async () => {
    const r = await resolvePortPair({
      defaults: { api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT },
    });
    // 4000/3001 may legitimately be busy on the machine running the tests, in which
    // case the resolver moves — what's asserted is that they were the PREFERENCE.
    expect(r.preferred).toEqual({ api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT });
  });

  it("hands out free ports (never 4000/3001) when given no defaults", async () => {
    // The desktop app: a packaged build must not fight a dev server, and its users
    // never type the port.
    const r = await resolvePortPair();

    expect(r.api).not.toBe(DEFAULT_API_PORT);
    expect(r.dashboard).not.toBe(DEFAULT_DASHBOARD_PORT);
    expect(r.api).not.toBe(r.dashboard);
    expect(r.switched).toEqual({ api: false, dashboard: false });
  });

  it("reuses the remembered pair with no defaults (the desktop restart)", async () => {
    const stored = { api: await getFreePort(), dashboard: 0 };
    stored.dashboard = await freePortAway([stored.api]);

    const r = await resolvePortPair({ stored });

    expect(r).toMatchObject({ api: stored.api, dashboard: stored.dashboard });
  });

  it("keeps the two ports distinct even when asked for the same one twice", async () => {
    const { port } = await freePair();

    const r = await resolvePortPair({ api: port, dashboard: port });

    expect(r.api).toBe(port);
    expect(r.dashboard).not.toBe(port);
  });

  it("skips an explicit 0 and uses the next usable stored port", async () => {
    // `--port 0` is truthy as a flag string, and node:net treats 0 as "any port",
    // so the probe succeeds and the resolver used to return 0 for persistence.
    const storedApi = await getFreePort();
    const storedDash = await freePortAway([storedApi]);

    const r = await resolvePortPair({
      api: 0,
      dashboard: 0,
      stored: { api: storedApi, dashboard: storedDash },
      defaults: { api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT },
    });

    expect(r.api).toBe(storedApi);
    expect(r.dashboard).toBe(storedDash);
    expect(r.preferred).toEqual({ api: storedApi, dashboard: storedDash });
    expect(r.switched).toEqual({ api: false, dashboard: false });
  });

  it("skips a remembered 0 and uses the documented defaults", async () => {
    const r = await resolvePortPair({
      stored: { api: 0, dashboard: 0 },
      defaults: { api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT },
    });

    expect(r.preferred).toEqual({ api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT });
    expect(r.api).not.toBe(0);
    expect(r.dashboard).not.toBe(0);
    expectUsablePort(r.api);
    expectUsablePort(r.dashboard);
  });

  it("skips invalid explicit and remembered values without probing them", async () => {
    const storedApi = await getFreePort();
    const storedDash = await freePortAway([storedApi]);
    const invalid = [Number.NaN, 1.5, -1, 65536, Number.POSITIVE_INFINITY];

    for (const api of invalid) {
      const r = await resolvePortPair({
        api,
        dashboard: api,
        previous: { api: -5, dashboard: 1.5 },
        stored: { api: storedApi, dashboard: storedDash },
        defaults: { api: DEFAULT_API_PORT, dashboard: DEFAULT_DASHBOARD_PORT },
      });
      expect(r.api).toBe(storedApi);
      expect(r.dashboard).toBe(storedDash);
      expect(r.preferred).toEqual({ api: storedApi, dashboard: storedDash });
    }
  });

  it("falls through an unusable explicit and stored port to the default", async () => {
    const dashboard = await getFreePort();

    const r = await resolvePortPair({
      api: 0,
      dashboard,
      previous: { api: -1 },
      stored: { api: 65536 },
      defaults: { api: DEFAULT_API_PORT },
    });

    expect(r.dashboard).toBe(dashboard);
    expect(r.preferred.api).toBe(DEFAULT_API_PORT);
    expect(r.api).not.toBe(0);
    expectUsablePort(r.api);
  });

  it("reclaims a remembered port when the explicit value is not usable", async () => {
    const { port } = await freePair();
    await occupy(port);
    const dashboard = await freePortAway([port]);

    const r = await resolvePortPair({
      api: 0,
      dashboard,
      stored: { api: port },
      reclaimable: [port],
    });

    expect(r.api).toBe(port);
    expect(r.preferred.api).toBe(port);
    expect(r.switched.api).toBe(false);
  });

  it("keeps a usable explicit port ahead of a reclaimable remembered one", async () => {
    const explicit = await getFreePort();
    const remembered = await freePortAway([explicit]);
    await occupy(remembered);
    const dashboard = await freePortAway([explicit, remembered]);

    const r = await resolvePortPair({
      api: explicit,
      dashboard,
      stored: { api: remembered },
      reclaimable: [remembered],
      defaults: { api: DEFAULT_API_PORT },
    });

    expect(r.api).toBe(explicit);
    expect(r.preferred.api).toBe(explicit);
    expect(r.switched.api).toBe(false);
  });

  it("keeps a free upper-bound port and moves inside the range when it is busy", async () => {
    const dashboard = await freePortAway([65535]);
    if (await isPortFree(65535)) {
      const kept = await resolvePortPair({ api: 65535, dashboard });
      expect(kept.api).toBe(65535);
      expect(kept.preferred.api).toBe(65535);
      expect(kept.switched.api).toBe(false);
      await occupy(65535);
    }

    const moved = await resolvePortPair({
      api: 65535,
      dashboard: await freePortAway([65535]),
    });
    expect(moved.preferred.api).toBe(65535);
    expect(moved.switched.api).toBe(true);
    expect(moved.api).not.toBe(65535);
    expectUsablePort(moved.api);
    expectUsablePort(moved.dashboard);
  });

  it("hands out free ports when the remembered pair is unusable and there are no defaults", async () => {
    const r = await resolvePortPair({ stored: { api: 0, dashboard: Number.NaN } });

    expect(r.api).not.toBe(DEFAULT_API_PORT);
    expect(r.dashboard).not.toBe(DEFAULT_DASHBOARD_PORT);
    expect(r.api).not.toBe(r.dashboard);
    expect(r.switched).toEqual({ api: false, dashboard: false });
    expectUsablePort(r.api);
    expectUsablePort(r.dashboard);
  });
});

describe("findPortNear", () => {
  it("never returns an excluded port when the OS fallback exhausts its retries", async () => {
    await expect(findPortNear(65536, { skip: () => true })).rejects.toThrow(/distinct free port/);
  });

  it("skips ports the caller excluded", async () => {
    const { port, next } = await freePair();

    const found = await findPortNear(port, { skip: (p) => p === port || p === next });

    expect(found).not.toBe(port);
    expect(found).not.toBe(next);
  });

  it("does not probe 0 or an out-of-range port", async () => {
    await expect(isPortFree(0)).resolves.toBe(false);
    await expect(isPortFree(-1)).resolves.toBe(false);
    await expect(isPortFree(1.5)).resolves.toBe(false);
    await expect(isPortFree(65536)).resolves.toBe(false);
    await expect(isPortFree(Number.NaN)).resolves.toBe(false);
    await expect(waitPortFree(0, { timeoutMs: 50, intervalMs: 10 })).resolves.toBe(false);
    await expect(waitPortFree(65536, { timeoutMs: 50, intervalMs: 10 })).resolves.toBe(false);

    const above = await findPortNear(65536);
    const fromZero = await findPortNear(0);
    expectUsablePort(above);
    expectUsablePort(fromZero);
    expect(fromZero).not.toBe(0);
  });
});
