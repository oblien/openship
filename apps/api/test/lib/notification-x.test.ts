import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import type { NotificationChannel, NotificationDelivery } from "@repo/db";

/**
 * X notification channel: PKCE round trip, rotating-token refresh and the
 * public post text. Every X call is a local fake.
 *
 * Posts are public, so the post builder is asserted to drop error text and
 * log excerpts that other channels carry.
 */
type FakeResponse = { ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> };
const respond = (status: number, body: unknown): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  json: async () => body,
});

const h = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  findById: vi.fn(),
  replaceConfigIfUnchanged: vi.fn(),
  env: { CLOUD_MODE: false, NOTIFY_WEBHOOK_ALLOW_INTERNAL: false, X_CLIENT_ID: "client-1", X_CLIENT_SECRET: "secret-1" } as Record<string, unknown>,
}));

vi.mock("@repo/platform/engine/lib/safe-fetch", () => ({ safeFetch: (...args: unknown[]) => h.safeFetch(...args) }));
vi.mock("@repo/platform/engine/config/env", () => ({ get env() { return h.env; } }));
vi.mock("@repo/db", () => ({
  repos: { notificationChannel: { findById: h.findById, replaceConfigIfUnchanged: h.replaceConfigIfUnchanged } },
}));
vi.mock("@repo/platform/engine/lib/mail", () => ({ sendMail: vi.fn() }));
vi.mock("@repo/platform/engine/lib/encryption", () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ""),
}));
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: () => ({ run: <T>(fn: () => Promise<T>) => fn() }),
}));
vi.mock("@repo/platform/engine/lib/public-url", () => ({
  resolveApiPublicUrl: () => "https://openship.example.com",
  resolveDashboardPublicUrl: () => "https://openship.example.com",
}));

const { sendTestToChannel, buildXPost } = await import("@repo/platform/engine/lib/notification-workers");
const x = await import("@repo/platform/engine/lib/notification-x");

const inOneHour = () => new Date(Date.now() + 3600_000).toISOString();
const xChannel = (config: Record<string, unknown>) =>
  ({ id: "ch_x", userId: "u1", kind: "x", config }) as unknown as NotificationChannel;
const delivery = (payload: Record<string, unknown>) =>
  ({ id: "d1", category: "deploy.failed", payload }) as unknown as NotificationDelivery;

beforeEach(() => {
  h.safeFetch.mockReset();
  h.findById.mockReset();
  h.replaceConfigIfUnchanged.mockReset();
});

describe("X OAuth authorization", () => {
  it("builds a PKCE S256 consent URL whose state is bound to the channel", () => {
    const auth = x.createXAuthorization("ch_x");
    const url = new URL(auth.authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(x.X_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://openship.example.com/api/notifications/x/callback");
    expect(url.searchParams.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["tweet.write", "users.read", "offline.access"]));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(auth.verifier).digest("base64url"));

    const state = url.searchParams.get("state")!;
    expect(x.channelIdFromXState(state)).toBe("ch_x");
    const pending = { stateHash: auth.stateHash, verifier: auth.verifier, expiresAt: auth.expiresAt };
    expect(x.xStateMatches(state, pending)).toBe(true);
    expect(x.xStateMatches(`${state}x`, pending)).toBe(false);
    expect(x.xStateMatches(state, { ...pending, expiresAt: new Date(Date.now() - 1).toISOString() })).toBe(false);
    expect(x.xStateMatches(state, undefined)).toBe(false);
  });

  it("keeps malformed token responses out of error messages", async () => {
    h.safeFetch.mockResolvedValueOnce(new Response("private-token", { status: 200 }));
    await expect(x.refreshXTokens("refresh")).rejects.toThrow(/^X returned invalid JSON$/);
  });

  it("rejects malformed state values", () => {
    expect(x.channelIdFromXState("")).toBeNull();
    expect(x.channelIdFromXState("nodot")).toBeNull();
    expect(x.channelIdFromXState(".abc")).toBeNull();
    expect(x.channelIdFromXState("abc.")).toBeNull();
  });

  it("exchanges the code with the verifier and HTTP Basic client auth", async () => {
    h.safeFetch.mockResolvedValueOnce(respond(200, { access_token: "at", refresh_token: "rt", expires_in: 7200 }));
    await expect(x.exchangeXCode("code-1", "verifier-1")).resolves.toEqual({
      accessToken: "at", refreshToken: "rt", expiresInSeconds: 7200,
    });
    const [url, opts] = h.safeFetch.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe(x.X_TOKEN_URL);
    expect(opts.headers.Authorization).toBe(`Basic ${Buffer.from("client-1:secret-1").toString("base64")}`);
    const body = new URLSearchParams(opts.body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code_verifier")).toBe("verifier-1");
    expect(body.get("client_id")).toBe("client-1");
  });
});

describe("X delivery", () => {
  it("posts with the stored token when it is still fresh", async () => {
    h.safeFetch.mockResolvedValueOnce(respond(201, { data: { id: "1" } }));
    await sendTestToChannel(xChannel({ accessToken: "enc:at", refreshToken: "enc:rt", expiresAt: inOneHour() }));
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = h.safeFetch.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe(x.X_POST_URL);
    expect(opts.headers.Authorization).toBe("Bearer at");
    expect(JSON.parse(opts.body).text).toContain("Openship test notification");
  });

  it("refreshes an expiring token, stores the rotated pair and posts with the new token", async () => {
    const stale = { accessToken: "enc:old", refreshToken: "enc:rt-old", expiresAt: new Date(Date.now() + 5_000).toISOString(), username: "ops" };
    const channel = xChannel(stale);
    h.findById.mockResolvedValueOnce({ ...channel, config: stale });
    h.replaceConfigIfUnchanged.mockImplementation(async (row: NotificationChannel, config: Record<string, unknown>) => ({ ...row, config }));
    h.safeFetch
      .mockResolvedValueOnce(respond(200, { access_token: "new", refresh_token: "rt-new", expires_in: 7200 }))
      .mockResolvedValueOnce(respond(201, { data: { id: "1" } }));

    await sendTestToChannel(channel);

    const refresh = new URLSearchParams((h.safeFetch.mock.calls[0] as [string, { body: string }])[1].body);
    expect(refresh.get("grant_type")).toBe("refresh_token");
    expect(refresh.get("refresh_token")).toBe("rt-old");
    const saved = h.replaceConfigIfUnchanged.mock.calls[0]![1] as Record<string, string>;
    expect(saved).toMatchObject({ accessToken: "enc:new", refreshToken: "enc:rt-new", username: "ops" });
    expect(Date.parse(saved.expiresAt!)).toBeGreaterThan(Date.now() + 3600_000);
    // The caller's object reflects the rotation, so verify-if-unchanged sees the stored config.
    expect(channel.config).toEqual(saved);
    const post = h.safeFetch.mock.calls[1] as [string, { headers: Record<string, string> }];
    expect(post[1].headers.Authorization).toBe("Bearer new");
  });

  it("uses a token another worker already refreshed instead of spending the grant again", async () => {
    const channel = xChannel({ accessToken: "enc:old", refreshToken: "enc:rt", expiresAt: new Date(Date.now() - 1).toISOString() });
    h.findById.mockResolvedValueOnce({ ...channel, config: { accessToken: "enc:other", refreshToken: "enc:rt2", expiresAt: inOneHour() } });
    h.safeFetch.mockResolvedValueOnce(respond(201, {}));
    await sendTestToChannel(channel);
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect((h.safeFetch.mock.calls[0] as [string, { headers: Record<string, string> }])[1].headers.Authorization).toBe("Bearer other");
  });

  it("asks the user to reconnect when the refresh grant is revoked", async () => {
    const cfg = { accessToken: "enc:old", refreshToken: "enc:rt", expiresAt: new Date(Date.now() - 1).toISOString() };
    h.findById.mockResolvedValueOnce({ ...xChannel(cfg), config: cfg });
    h.safeFetch.mockResolvedValueOnce(respond(400, { error: "invalid_request" }));
    await expect(sendTestToChannel(xChannel(cfg))).rejects.toThrow(/Reconnect the X account/);
    expect(h.replaceConfigIfUnchanged).not.toHaveBeenCalled();
  });

  it("fails clearly when no account is connected", async () => {
    await expect(sendTestToChannel(xChannel({}))).rejects.toThrow("X channel is not connected to an account");
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it("reports duplicate posts and rate limits without echoing the provider body", async () => {
    const cfg = { accessToken: "enc:at", refreshToken: "enc:rt", expiresAt: inOneHour() };
    h.safeFetch.mockResolvedValueOnce(respond(403, { detail: "You are not allowed to create a Tweet with duplicate content. secret-detail" }));
    const dup = await sendTestToChannel(xChannel(cfg)).catch((e: Error) => e);
    expect(dup.message).toBe("X rejected a duplicate post (HTTP 403)");
    h.safeFetch.mockResolvedValueOnce(respond(429, "slow down"));
    await expect(sendTestToChannel(xChannel(cfg))).rejects.toThrow("X rate limit reached (HTTP 429)");
  });
});

describe("X post text", () => {
  it("keeps the headline, project and link but never error text or logs", () => {
    const text = buildXPost(delivery({
      projectName: "shop",
      serviceName: "api",
      url: "https://shop.example.com/deployments/proj_secret?token=secret#private",
      message: "Private incident details",
      errorMessage: "DATABASE_URL=postgres://user:pw@db/prod refused",
      logExcerpt: "stack trace with secrets",
      commitSha: "abcdef1234567890",
      resourceType: "project",
      resourceId: "proj_secret",
    }));
    expect(text).toContain("shop / api");
    expect(text.endsWith("https://shop.example.com")).toBe(true);
    expect(text).not.toMatch(/secret|Private incident|#private/);
    expect(text).not.toContain("postgres://");
    expect(text).not.toContain("stack trace");
    expect(text).not.toContain("abcdef12");
    expect(text).not.toContain("proj_secret");
  });

  it("fits X's weighted 280 limit, counting links as 23 and CJK as 2", () => {
    expect(x.xWeightedLength("abc")).toBe(3);
    expect(x.xWeightedLength("部署")).toBe(4);
    expect(x.xWeightedLength(`see https://example.com/${"a".repeat(100)}`)).toBe(4 + 23);

    const url = `https://example.com/${"p".repeat(200)}`;
    for (const filler of ["a", "部", "é"]) {
      const text = x.buildXPostText({ title: filler.repeat(400), message: filler.repeat(400), project: "p", url });
      expect(x.xWeightedLength(text)).toBeLessThanOrEqual(x.X_POST_LIMIT);
      expect(text.endsWith(url)).toBe(true);
      expect(text).toContain("…");
    }
  });

  it("leaves short posts untouched", () => {
    expect(x.buildXPostText({ title: "Deploy failed", message: "Build errored.", project: "shop" }))
      .toBe("Deploy failed\nshop\nBuild errored.");
  });
});
