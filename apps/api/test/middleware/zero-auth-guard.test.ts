/**
 * Guard for the unauth instance-takeover fix (CWE-306). zeroAuthAllowed is the
 * single gate both authMiddleware and the public /upgrade-to-auth route use;
 * these lock in that a fresh network-reachable install can NEVER bootstrap an
 * admin, and only a loopback desktop (or explicit opt-in) may.
 */

import { Hono } from "hono";
import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("@repo/platform/engine/config/env", () => ({
  env: {
    DEPLOY_MODE: "docker",
    OPENSHIP_ALLOW_ZERO_AUTH: false,
    OPENSHIP_REQUIRE_AUTH: false,
    OPENSHIP_PUBLIC_URL: undefined as string | undefined,
  },
}));
vi.mock("@repo/platform/engine/lib/auth-mode", () => ({ getAuthMode: vi.fn(async () => "none") }));
vi.mock("@/middleware/loopback-peer", () => ({
  isLoopbackRequest: vi.fn(() => true),
  peerAddress: () => "203.0.113.9",
}));

import { env } from "@repo/platform/engine/config/env";
import { getAuthMode } from "@repo/platform/engine/lib/auth-mode";
import { isLoopbackRequest } from "@/middleware/loopback-peer";
import { localHostGuard, zeroAuthAllowed } from "@/middleware/zero-auth-guard";

const ctx = {} as never;
const e = env as unknown as Record<string, unknown>;

beforeEach(() => {
  e.CLOUD_MODE = false;
  e.DEPLOY_MODE = "docker";
  e.OPENSHIP_ALLOW_ZERO_AUTH = false;
  e.OPENSHIP_REQUIRE_AUTH = false;
  e.OPENSHIP_PUBLIC_URL = undefined;
  (getAuthMode as ReturnType<typeof vi.fn>).mockResolvedValue("none");
  (isLoopbackRequest as ReturnType<typeof vi.fn>).mockReturnValue(true);
});

describe("zeroAuthAllowed", () => {
  test("fresh self-hosted (authMode resolves to local) → refused", async () => {
    (getAuthMode as ReturnType<typeof vi.fn>).mockResolvedValue("local");
    expect((await zeroAuthAllowed(ctx)).ok).toBe(false);
  });

  test("mode=none + docker + no opt-in → refused even from loopback", async () => {
    expect((await zeroAuthAllowed(ctx)).ok).toBe(false);
  });

  test("mode=none + opt-in but NON-loopback peer → refused", async () => {
    e.OPENSHIP_ALLOW_ZERO_AUTH = true;
    (isLoopbackRequest as ReturnType<typeof vi.fn>).mockReturnValue(false);
    expect((await zeroAuthAllowed(ctx)).ok).toBe(false);
  });

  test("mode=none + publicly-served (OPENSHIP_PUBLIC_URL) → refused", async () => {
    e.DEPLOY_MODE = "desktop";
    e.OPENSHIP_PUBLIC_URL = "https://openship.example";
    expect((await zeroAuthAllowed(ctx)).ok).toBe(false);
  });

  test("mode=none + desktop + loopback → allowed (the only happy path)", async () => {
    e.DEPLOY_MODE = "desktop";
    expect((await zeroAuthAllowed(ctx)).ok).toBe(true);
  });

  test("mode=none + docker + explicit opt-in + loopback → allowed", async () => {
    e.OPENSHIP_ALLOW_ZERO_AUTH = true;
    expect((await zeroAuthAllowed(ctx)).ok).toBe(true);
  });
});

describe("localHostGuard", () => {
  const app = new Hono().use("*", localHostGuard).all("*", (c) => c.body(null, 204));
  beforeEach(() => {
    e.DEPLOY_MODE = "desktop";
    vi.mocked(getAuthMode).mockClear();
  });

  test.each(["127.0.0.1:4000", "localhost", "LOCALHOST:65535", "[::1]:1"])(
    "permits Desktop host %s without querying settings", async (host) => {
      expect((await app.request("/", { headers: { host } })).status).toBe(204);
      expect(getAuthMode).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, "example.org", "localhost.example.org", "0.0.0.0", "127.0.0.1:0",
    "localhost:65536", "localhost:abc", "127.0.0.1, localhost", "user@localhost", "localhost/path"])(
    "rejects missing or non-local authority %s even on reads without Origin", async (host) => {
      const headers = new Headers({ "x-forwarded-host": "localhost" });
      if (host) headers.set("host", host);
      expect((await app.request("/", { headers })).status).toBe(403);
      expect(getAuthMode).not.toHaveBeenCalled();
    },
  );

  test.each(["POST", "OPTIONS", "GET"])("guards %s before dispatch", async (method) => {
    const headers = new Headers({ host: "example.org" });
    if (method === "GET") headers.set("upgrade", "websocket");
    expect((await app.request("/", { method, headers })).status).toBe(403);
  });

  test("protects explicit local zero-auth and preserves authenticated self-hosting and Cloud", async () => {
    const read = async () => (await app.request("/", { headers: { host: "app.example.org" } })).status;
    e.DEPLOY_MODE = "docker";
    expect(await read()).toBe(204);
    e.OPENSHIP_ALLOW_ZERO_AUTH = true;
    expect(await read()).toBe(403);
    vi.mocked(getAuthMode).mockResolvedValue("local");
    expect(await read()).toBe(204);
    vi.mocked(getAuthMode).mockResolvedValue("none");
    e.CLOUD_MODE = true;
    expect(await read()).toBe(204);
  });
});
