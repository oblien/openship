import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudflareBackupStorage } from "../src/engine/modules/backup-destinations/cloudflare-r2";

const accountId = "a".repeat(32);
const bucket = `openship-backup-${"b".repeat(32)}`;
const keyId = "c".repeat(32);
const account = `/accounts/${accountId}`;
const buckets = `${account}/r2/buckets`;
const token = "cfat_fixture";
const reply = (result: unknown, status = 200) =>
  Response.json({ result, success: status < 400, errors: [{ message: "provider detail" }] }, { status });

function fixture(owner: "account" | "user" = "account") {
  const state = {
    exists: false,
    conflict: false,
    markerFailures: 0,
    verified: true,
    public: false,
    domains: [] as { enabled: boolean }[],
    rules: [] as { id: string; enabled: boolean; deleteObjectsTransition?: unknown }[],
    attempts: [] as string[],
    sessions: [] as unknown[],
    mintStatus: 200,
    incomplete: false,
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const path = url.slice("https://api.cloudflare.com/client/v4".length);
    const body = () => JSON.parse(String(init.body));
    state.attempts.push(`${method} ${path}`);
    if (path.endsWith("/tokens/verify")) {
      if (path !== `${owner === "user" ? "/user" : account}/tokens/verify`) return reply(null, 401);
      return reply({ id: keyId, status: state.verified ? "active" : "disabled" });
    }
    if (path === `${buckets}/${bucket}`) return reply({ name: bucket }, state.exists ? 200 : 404);
    if (path === buckets && method === "POST") {
      if (state.conflict) return reply(null, 409);
      state.exists = true;
      return reply({ name: body().name });
    }
    if (path === `${buckets}/${bucket}/lifecycle`) {
      if (method === "PUT" && state.markerFailures > 0) {
        state.markerFailures--;
        return reply(null, 503);
      }
      if (method === "PUT") {
        state.rules = body().rules;
        return reply({});
      }
      return reply({ rules: state.rules });
    }
    if (path === `${buckets}/${bucket}/domains/managed`) return reply({ enabled: state.public });
    if (path === `${buckets}/${bucket}/domains/custom`) return reply({ domains: state.domains });
    if (path === `${account}/r2/temp-access-credentials` && method === "POST") {
      state.sessions.push(body());
      return reply(
        {
          accessKeyId: "temporary",
          secretAccessKey: "temporary-secret",
          sessionToken: state.incomplete ? "" : `session-${state.sessions.length}`,
          other: "provider detail",
        },
        state.mintStatus,
      );
    }
    throw new Error(`Unexpected request to ${path}`);
  });
  return state;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Cloudflare R2 backup storage", () => {
  it("provisions once and refreshes temporary credentials scoped to one bucket", async () => {
    const state = fixture();
    const storage = cloudflareBackupStorage(accountId, token);
    expect(storage.endpoint).toBe(`https://${accountId}.r2.cloudflarestorage.com`);
    expect(storage.region).toBe("auto");
    await storage.provision(bucket);
    await storage.provision(bucket);
    expect(state.attempts.filter((path) => !path.startsWith("GET "))).toEqual([
      `POST ${buckets}`,
      `PUT ${buckets}/${bucket}/lifecycle`,
    ]);
    expect(state.rules).toEqual([
      {
        id: expect.stringMatching(/^openship-uploads-[a-f0-9]{32}$/),
        enabled: true,
        conditions: { prefix: "" },
        abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } },
      },
    ]);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(await storage.credentials(bucket)).toEqual({
      accessKeyId: "temporary",
      secretAccessKey: "temporary-secret",
      sessionToken: "session-1",
      expiration: new Date(now + 3_600_000),
    });
    expect((await storage.credentials(bucket)).sessionToken).toBe("session-2");
    const expected = {
      parentAccessKeyId: keyId,
      bucket,
      permission: "object-read-write",
      ttlSeconds: 3600,
    };
    expect(state.sessions).toEqual([expected, expected]);
  });

  it.each([
    ["cfut_fixture", "user"],
    ["legacy-token", "account"],
  ] as const)(
    "resolves the correct token ID for %s on a later backup run",
    async (credential, owner) => {
      const state = fixture(owner);
      await cloudflareBackupStorage(accountId, credential).provision(bucket);
      await cloudflareBackupStorage(accountId, credential).credentials(bucket);
      expect(state.sessions[0]).toMatchObject({ parentAccessKeyId: keyId });
    },
  );

  it("recovers a transient setup failure and refuses to recreate a missing ownership marker later", async () => {
    const state = fixture();
    state.markerFailures = 1;
    const storage = cloudflareBackupStorage(accountId, token);
    await storage.provision(bucket);
    state.rules = [];
    await expect(storage.provision(bucket)).rejects.toMatchObject({ code: "R2_UNMANAGED_BUCKET" });
    expect(state.attempts.filter((attempt) => attempt.startsWith("PUT "))).toHaveLength(2);
    expect(state.attempts.filter((attempt) => attempt.startsWith("POST "))).toHaveLength(1);
  });

  it("explains recovery after interrupted setup without adopting or deleting the unmarked bucket", async () => {
    const state = fixture();
    state.markerFailures = 2;
    await expect(cloudflareBackupStorage(accountId, token).provision(bucket)).rejects.toMatchObject({
      code: "R2_UNAVAILABLE",
    });
    expect(state.exists).toBe(true);
    state.attempts = [];
    const retry = cloudflareBackupStorage(accountId, token);
    await expect(retry.provision(bucket)).rejects.toMatchObject({
      code: "R2_UNMANAGED_BUCKET",
      message: expect.stringMatching(/interrupted.*empty.*unused.*retry/i),
    });
    await expect(retry.credentials(bucket)).rejects.toMatchObject({ code: "R2_UNMANAGED_BUCKET" });
    expect(state.attempts.every((attempt) => attempt.startsWith("GET "))).toBe(true);
  });

  it.each(["ownership", "additional"])(
    "blocks setup when an enabled %s rule deletes backups and preserves existing access",
    async (kind) => {
      const state = fixture();
      const storage = cloudflareBackupStorage(accountId, token);
      await storage.provision(bucket);
      if (kind === "additional") state.rules.push({ id: "expire", enabled: true });
      const rule = state.rules.at(-1)!;
      rule.deleteObjectsTransition = { condition: { type: "Age", maxAge: 86400 } };
      await expect(storage.provision(bucket)).rejects.toMatchObject({
        code: "R2_OBJECT_EXPIRATION",
        message: expect.stringContaining(bucket),
      });
      await expect(storage.credentials(bucket)).resolves.toMatchObject({ sessionToken: "session-1" });
      rule.enabled = false;
      await storage.provision(bucket);
      expect(state.attempts.filter((attempt) => attempt.startsWith("PUT "))).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "refuses an unrelated bucket even on a create conflict (existing %s)",
    async (exists) => {
      const state = fixture();
      state.exists = exists;
      state.conflict = true;
      state.rules = [{ id: "another-bucket", enabled: true }];
      const storage = cloudflareBackupStorage(accountId, token);
      await expect(storage.provision(bucket)).rejects.toMatchObject({ code: "R2_UNMANAGED_BUCKET" });
      await expect(storage.credentials(bucket)).rejects.toMatchObject({ code: "R2_UNMANAGED_BUCKET" });
      expect(state.attempts.some((path) => path.startsWith("PUT "))).toBe(false);
      expect(state.sessions).toEqual([]);
    },
  );

  it.each(["managed", "custom"])("blocks a %s public domain enabled after setup", async (domain) => {
    const state = fixture();
    const storage = cloudflareBackupStorage(accountId, token);
    await storage.provision(bucket);
    if (domain === "managed") state.public = true;
    else state.domains = [{ enabled: false }, { enabled: true }];
    await expect(storage.credentials(bucket)).rejects.toMatchObject({ code: "R2_PUBLIC_BUCKET" });
    expect(state.sessions).toEqual([]);
  });

  it("does not create buckets with inactive tokens or untrusted identifiers", async () => {
    const state = fixture();
    state.verified = false;
    expect(() => cloudflareBackupStorage("example.invalid", token)).toThrow();
    const storage = cloudflareBackupStorage(accountId, token);
    await expect(storage.provision("../other")).rejects.toMatchObject({ code: "R2_INVALID_BUCKET" });
    await expect(storage.provision(bucket)).rejects.toMatchObject({ code: "R2_ACCESS_REQUIRED" });
    expect(state.attempts).toEqual([`GET ${account}/tokens/verify`]);
  });

  it("rejects incomplete sessions and reports permission failures without provider details", async () => {
    const state = fixture();
    const storage = cloudflareBackupStorage(accountId, token);
    await storage.provision(bucket);
    state.incomplete = true;
    await expect(storage.credentials(bucket)).rejects.toMatchObject({ code: "R2_INVALID_SESSION" });
    state.mintStatus = 403;
    await expect(storage.credentials(bucket)).rejects.toMatchObject({
      code: "R2_ACCESS_REQUIRED",
      message: expect.stringMatching(/Workers R2 Storage Write/),
    });
    await expect(storage.credentials(bucket)).rejects.not.toThrow(
      /temporary-secret|provider detail|cfat_fixture/,
    );
  });
});
