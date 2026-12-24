import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloudBackupProviderForCredential,
  cloudflareCanListZones,
  cloudflareDiscoveryOnly,
  getCredentialProvider,
  splitCredentialValues,
  validateCredentialValues,
} from "@repo/core";
import {
  cloudflareServiceChecks,
  verifyCredentialValues,
} from "../src/engine/modules/credentials/verify";

vi.mock("../src/engine/config/env", () => ({ env: {} }));

const provider = getCredentialProvider("cloudflare")!;
const accountId = "a".repeat(32);
const apiToken = "cfat_fixture";
const storage = { accountId, manageWorkers: "off", manageDns: "off", verifyR2: "on" };
const verify = () =>
  verifyCredentialValues(provider, {
    selector: null,
    publicFields: storage,
    secrets: { apiToken },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cloudflare backup connections", () => {
  it("requires an account ID and keeps the token private", () => {
    expect(validateCredentialValues(provider, { ...storage, accountId: "", apiToken })).toEqual([
      expect.stringContaining("Cloudflare account ID"),
    ]);
    expect(validateCredentialValues(provider, { ...storage, apiToken })).toEqual([]);
    expect(splitCredentialValues(provider, { ...storage, apiToken })).toEqual({
      publicFields: storage,
      secrets: { apiToken },
    });
    expect(cloudflareCanListZones(storage)).toBe(false);
    expect(cloudflareDiscoveryOnly(provider.id, storage)).toBe(false);
  });

  it("connects an R2-only account with a read-only request and no DNS or Worker probes", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ success: true, result: { buckets: [] } }),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await verify()).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets?per_page=1`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${apiToken}` }),
      }),
    );
    expect(fetch.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  });

  it("checks only R2 when extending an active DNS connection with an account ID", () => {
    const previous = { manageDns: "on" };
    const next = { ...previous, accountId, verifyR2: "on" };
    expect(validateCredentialValues(provider, next, { existingSecretKeys: ["apiToken"] })).toEqual([]);
    expect(cloudflareCanListZones(next)).toBe(true);
    expect(cloudflareServiceChecks(next, previous)).toEqual({
      workers: false,
      zones: false,
      backups: true,
    });
  });

  it("rejects a refused or malformed R2 listing without exposing provider messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ success: false, errors: [{ message: "provider detail" }] }, { status: 403 }),
        )
        .mockResolvedValueOnce(Response.json({ success: true, result: [] })),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await verify();
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("R2 buckets") });
      expect(JSON.stringify(result)).not.toContain("provider detail");
    }
  });

  it("rechecks a new R2 grant or account and preserves ordinary DNS, discovery and Workers connections", () => {
    const workers = { accountId, manageWorkers: "on", manageDns: "off" };
    expect(cloudBackupProviderForCredential(provider.id, workers)).toBe("cloudflare");
    expect(
      cloudBackupProviderForCredential(provider.id, { ...storage, authorization: "oauth" }),
    ).toBeUndefined();
    expect(cloudflareServiceChecks(workers)).toEqual({ workers: true, zones: false, backups: false });
    expect(cloudflareServiceChecks({})).toEqual({ workers: false, zones: true, backups: false });
    expect(cloudflareDiscoveryOnly(provider.id, { manageDns: "off", dnsAccess: "discovery" })).toBe(
      true,
    );
    expect(cloudflareServiceChecks(storage, workers)).toEqual({
      workers: false,
      zones: false,
      backups: true,
    });
    expect(cloudflareServiceChecks(storage, storage).backups).toBe(false);
    expect(cloudflareServiceChecks({ ...storage, accountId: "b".repeat(32) }, storage).backups).toBe(
      true,
    );
    expect(cloudflareServiceChecks({ ...storage, manageDns: "on" }, storage)).toEqual({
      workers: false,
      zones: true,
      backups: false,
    });
  });
});
