import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_MASK } from "@repo/core";

/**
 * DNS credentials now live in the generic `credential` table — `dns_credential` was one of
 * three places Openship kept a third-party secret. These cases still describe DNS
 * behaviour (zone matching, auth-failure handling, "re-connect" on an undecryptable token);
 * only the store underneath them changed, so the mock moved with it.
 */
// The review expiry tests advance the JS clock. An external Redis server
// would continue using wall time and leave the same previews valid.
vi.hoisted(() => { vi.stubEnv("OPENSHIP_CACHE_STORE", "memory"); });
afterAll(() => vi.unstubAllEnvs());

const credentialRepo = vi.hoisted(() => ({
  listByOrg: vi.fn(),
  findById: vi.fn(),
  findActive: vi.fn(),
  listActiveByProvider: vi.fn(),
  create: vi.fn(),
  update: vi.fn(async () => {}),
  markVerified: vi.fn(async () => {}),
  markInvalid: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  nameTaken: vi.fn(async () => false),
}));

const findByHostname = vi.hoisted(() => vi.fn());
vi.mock("@repo/db", () => ({
  repos: { credential: credentialRepo, domain: { findByHostname } },
  withAdvisoryLock: (_key: string, run: () => unknown) => run(),
}));

const decrypt = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/credential-encryption", () => ({
  encryptSecretField: (v: string | null | undefined) => (v ? `enc1:${v}` : null),
  decryptSecretField: decrypt,
}));

const provider = vi.hoisted(() => ({
  name: "cloudflare" as const,
  descriptor: {
    name: "cloudflare" as const,
    displayName: "Cloudflare",
    description: "",
    requiredScopes: [],
  },
  preflight: vi.fn(),
  findZone: vi.fn(),
  listRecords: vi.fn(),
  upsertRecord: vi.fn(),
  replaceTrafficType: vi.fn(),
  deleteRecord: vi.fn(),
  formatContent: vi.fn((_type: string, content: string) => content),
}));

/** A second registered provider, only consulted by the tests that register it. */
const doProvider = vi.hoisted(() => ({
  name: "digitalocean" as const,
  descriptor: {
    name: "digitalocean" as const,
    displayName: "DigitalOcean",
    description: "",
    requiredScopes: [],
  },
  preflight: vi.fn(),
  findZone: vi.fn(),
  listRecords: vi.fn(),
  upsertRecord: vi.fn(),
  deleteRecord: vi.fn(),
  pruneOrphanedMarkers: vi.fn(async () => {}),
  formatContent: vi.fn((_type: string, content: string) => content),
}));
const registered = vi.hoisted(() => ({ names: ["cloudflare"] as string[] }));

vi.mock("@repo/platform/engine/modules/dns/registry", () => ({
  resolveDnsProvider: (name: string) => (name === "digitalocean" ? doProvider : provider),
  listDnsProviders: () => registered.names,
  describeDnsProviders: () => [provider.descriptor],
}));

const {
  sanitizeCredential,
  listCredentials,
  resolveDnsManager,
  planRecords,
  applyReviewedRecords,
  provisionRecords,
  releaseRecords,
} = await import("@repo/platform/engine/modules/dns/dns-credential.service");
const { checkDnsRecordSnapshot, DnsApiError, OPENSHIP_RECORD_COMMENT, staleDnsPlan } =
  await import("@repo/platform/engine/modules/dns/types");

const row = (over: Record<string, unknown> = {}) => ({
  id: "dns_1",
  organizationId: "org_1",
  provider: "cloudflare",
  name: "Cloudflare production",
  // One `enc1:` envelope over a JSON object, keyed by the provider's field name — the
  // shape that lets a provider hold several secrets without new columns.
  secretsEnc: `enc1:${JSON.stringify({ apiToken: "cf-token" })}`,
  publicFields: {},
  selector: null,
  status: "active",
  lastVerifiedAt: new Date("2026-01-01"),
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  ...over,
});

const rec = (over: Record<string, unknown> = {}) => ({
  id: "rec_1",
  zoneId: "zone_1",
  type: "A" as const,
  name: "app.example.com",
  content: "192.0.2.1",
  ttl: 1,
  proxied: false,
  comment: OPENSHIP_RECORD_COMMENT,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  findByHostname.mockReset();
  registered.names = ["cloudflare"];
  provider.formatContent.mockImplementation((_type: string, content: string) => content);
  decrypt.mockImplementation((v: string) => String(v).replace(/^enc1:/, ""));
  provider.findZone.mockResolvedValue({ id: "zone_1", name: "example.com", status: "active" });
});

describe("credential sanitization", () => {
  it.each(["digitalocean", "cloudflare"])("excludes %s billing-only accounts from DNS", async (name) => {
    registered.names = [name];
    const billing = row({ provider: name, publicFields: { manageDns: "off", readBilling: "on" } });
    credentialRepo.listByOrg.mockResolvedValue([billing]);
    credentialRepo.listActiveByProvider.mockResolvedValue([billing]);
    expect(await listCredentials("org_1")).toEqual([]);
    expect((await resolveDnsManager("org_1", "app.example.com")).status).toBe("none");
    expect(provider.findZone).not.toHaveBeenCalled();
    expect(doProvider.findZone).not.toHaveBeenCalled();
  });

  it("returns a constant mask and never decrypts on a read path", async () => {
    credentialRepo.listByOrg.mockResolvedValue([row()]);

    const [out] = await listCredentials("org_1");

    expect(out?.tokenMasked).toBe(ENV_MASK);
    // The whole reason the mask is a constant: a read endpoint must not be a
    // partial-token disclosure, and it must not be able to throw on a rotated key.
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("does not leak the ciphertext either", () => {
    const out = sanitizeCredential(row() as never) as unknown as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain("cf-token");
    expect(out.apiTokenEnc).toBeUndefined();
  });

  it("survives a rotated encryption key instead of 500ing the list", async () => {
    decrypt.mockImplementation(() => {
      throw new Error("Unsupported state or unable to authenticate data");
    });
    credentialRepo.listByOrg.mockResolvedValue([row()]);

    await expect(listCredentials("org_1")).resolves.toHaveLength(1);
  });
});

describe("resolveDnsManager", () => {
  it("reports 'none' when the org has no credentials", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([]);
    expect(await resolveDnsManager("org_1", "app.example.com")).toEqual({ status: "none" });
  });

  it("keeps a Cloudflare zone-listing grant out of DNS record management", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([
      row({ publicFields: { authorization: "oauth" } }),
    ]);
    await expect(resolveDnsManager("org_1", "app.example.com")).resolves.toEqual({
      status: "none",
    });
    expect(provider.findZone).not.toHaveBeenCalled();
  });

  it("identifies manual discovery tokens in the inventory and excludes them from writes", async () => {
    const held = row({ publicFields: { dnsAccess: "discovery" } });
    credentialRepo.listByOrg.mockResolvedValue([held]);
    credentialRepo.listActiveByProvider.mockResolvedValue([held]);
    expect((await listCredentials("org_1"))[0].discoveryOnly).toBe(true);
    expect(await resolveDnsManager("org_1", "app.example.com")).toEqual({ status: "none" });
    expect(provider.findZone).not.toHaveBeenCalled();
  });

  it("matches the credential whose zone hosts the name", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("matched");
    if (out.status === "matched") expect(out.manager.zone.name).toBe("example.com");
  });

  it("distinguishes 'unavailable' from 'none' on a rate limit", async () => {
    // A 429 reported as "no provider manages this" reads as a config mistake the
    // operator did not make, and silently skips provisioning.
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 429, "Rate limited"));

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("unavailable");
  });

  it("reports 'unauthorized' with the credential id on a 401", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 401, "Invalid token"));

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("unauthorized");
    if (out.status === "unauthorized") {
      expect(out.credentialId).toBe("dns_1");
      expect(out.provider).toBe("cloudflare");
    }
  });

  it("treats a stored credential without a token as unauthorized, never asking the API", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([
      row({ secretsEnc: `enc1:${JSON.stringify({ apiToken: "  " })}` }),
    ]);

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out).toMatchObject({ status: "unauthorized", credentialId: "dns_1" });
    expect(provider.findZone).not.toHaveBeenCalled();
  });

  it("does not match a zone that is not active, so callers fall back to manual records", async () => {
    // DigitalOcean reports "pending" for a domain in the account whose name servers
    // point elsewhere: records written there are served by nobody.
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    provider.findZone.mockResolvedValue({
      id: "example.com",
      name: "example.com",
      status: "pending",
    });

    expect(await resolveDnsManager("org_1", "app.example.com")).toEqual({ status: "none" });
  });

  it("treats an undecryptable token as unauthorized, not as a crash", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    decrypt.mockImplementation(() => {
      throw new Error("bad key");
    });

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("unauthorized");
  });

  it("keeps looking past one broken credential to a working one", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([
      row({ id: "dns_broken" }),
      row({ id: "dns_good" }),
    ]);
    provider.findZone
      .mockRejectedValueOnce(new DnsApiError("cloudflare", 401, "Invalid token"))
      .mockResolvedValueOnce({ id: "zone_1", name: "example.com", status: "active" });

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("matched");
    if (out.status === "matched") expect(out.manager.credentialId).toBe("dns_good");
  });

  it.each(["cloudflare", "digitalocean"])(
    "selects the oldest matching credential when it belongs to %s",
    async (oldestProvider) => {
      registered.names = ["cloudflare", "digitalocean"];
      credentialRepo.listActiveByProvider.mockImplementation(async (_org: string, name: string) => [
        row({ id: `${name}_new`, provider: name, createdAt: new Date("2026-03-01") }),
        row({
          id: `${name}_old`,
          provider: name,
          createdAt: new Date(name === oldestProvider ? "2026-01-01" : "2026-02-01"),
        }),
      ]);
      doProvider.findZone.mockResolvedValue({
        id: "example.com",
        name: "example.com",
        status: "active",
      });

      const result = await resolveDnsManager("org_1", "app.example.com");

      expect(result).toMatchObject({
        status: "matched",
        manager: { credentialId: `${oldestProvider}_old`, provider: { name: oldestProvider } },
      });
    },
  );

  it("asks every registered provider's tokens, with each token's own provider", async () => {
    registered.names = ["cloudflare", "digitalocean"];
    credentialRepo.listActiveByProvider.mockImplementation(async (_org: string, name: string) =>
      name === "digitalocean"
        ? [row({ id: "dns_do", provider: "digitalocean" })]
        : [row({ id: "dns_cf" })],
    );
    provider.findZone.mockResolvedValue(null);
    doProvider.findZone.mockResolvedValue({
      id: "example.com",
      name: "example.com",
      status: "active",
    });

    const out = await resolveDnsManager("org_1", "app.example.com");
    expect(out.status).toBe("matched");
    if (out.status === "matched") {
      expect(out.manager.credentialId).toBe("dns_do");
      expect(out.manager.provider.name).toBe("digitalocean");
    }
    // The Cloudflare token was never handed to the DigitalOcean API, or vice versa.
    expect(provider.findZone).toHaveBeenCalledTimes(1);
    expect(doProvider.findZone).toHaveBeenCalledTimes(1);
  });
});

describe("planRecords", () => {
  beforeEach(() => credentialRepo.listActiveByProvider.mockResolvedValue([row()]));

  it.each([["token", "update"], ['"token"', "in-sync"]])(
    "plans Cloudflare's TXT formatting consistently for %s", async (content, action) => {
      provider.formatContent.mockImplementation((type, value) => type === "TXT" ? `"${value}"` : value);
      provider.listRecords.mockResolvedValue([rec({
        type: "TXT", name: "_openship-challenge.app.example.com", content,
      })]);
      const plan = await planRecords("org_1", "app.example.com", [{
        type: "TXT", name: "_openship-challenge.app.example.com", content: "token",
      }]);
      expect(plan.records[0]?.action).toBe(action);
    },
  );

  const plan1 = (over: Record<string, unknown> = {}) =>
    planRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1", ...over },
    ]);

  it("plans a second namespace proof without adopting another TXT value", async () => {
    provider.listRecords.mockResolvedValue([rec({
      type: "TXT", name: "_opsh.example.com", content: "verify=first",
    })]);
    const { records } = await planRecords("org_1", "app.example.com", [
      { type: "TXT", name: "_opsh.example.com", content: "verify=second", append: true },
    ]);
    expect(records).toMatchObject([{ action: "create", desired: "verify=second" }]);
  });

  it("cannot write a parent proof through a delegated child DNS zone", async () => {
    provider.findZone.mockResolvedValue({ id: "child", name: "app.example.com", status: "active" });
    const input = [{ type: "TXT" as const, name: "_opsh.example.com", content: "verify=parent", append: true as const }];
    const { records } = await planRecords("org_1", "app.example.com", input);
    expect(records).toMatchObject([{ action: "conflict", current: "Outside the connected DNS zone" }]);
    expect((await provisionRecords("org_1", "app.example.com", input)).provisioned).toBe(false);
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("adds sender verification and SPF at the zone apex without repointing other TXT records", async () => {
    const domain = "example.com";
    const proof = { type: "TXT", name: domain, content: "verification=ours", append: true } as const;
    const spf = { type: "TXT", name: domain, content: "v=spf1 include:sender.test ~all" } as const;
    const unrelated = rec({ type: "TXT", name: domain, content: "verification=another-service" });
    provider.listRecords.mockResolvedValue([unrelated]);
    expect((await planRecords("org_1", domain, [proof, spf])).records.map(r => r.action)).toEqual(["create", "create"]);
    provider.listRecords.mockResolvedValue([unrelated, rec({ type: "TXT", name: domain, content: '"v=spf1 mx -all"', comment: null })]);
    const review = await planRecords("org_1", domain, [spf]);
    expect(review.records).toMatchObject([{ action: "conflict", current: "v=spf1 mx -all" }]);
    expect(JSON.stringify(review)).not.toContain(unrelated.content);
    expect((await provisionRecords("org_1", domain, [spf])).records).toMatchObject([{ action: "conflict" }]);
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("never adopts an existing mailbox MX or SPF for an optional return path", async () => {
    const name = "bounce.example.com";
    const mx = { name, type: "MX", content: "feedback.provider.test", priority: 10, createOnly: true } as const;
    const spf = { name, type: "TXT", content: "v=spf1 include:provider.test ~all", createOnly: true } as const;
    for (const [desired, existing] of [
      [mx, [rec({ name, type: "MX", content: "mail.other.test", priority: 10, comment: null })]],
      [mx, [rec({ ...mx, priority: 1 })]],
      [mx, [rec(mx), rec({ ...mx, content: "mail.other.test" })]],
      [spf, [rec({ ...spf, content: "v=spf1 mx -all" })]],
    ] as const) {
      provider.listRecords.mockResolvedValue([...existing]);
      expect((await planRecords("org_1", "example.com", [desired])).records[0]?.action).toBe("conflict");
      expect((await provisionRecords("org_1", "example.com", [desired])).provisioned).toBe(false);
    }
    provider.listRecords.mockResolvedValue([rec({ ...spf, content: "verify=other" })]);
    expect((await planRecords("org_1", "example.com", [spf])).records[0]?.action).toBe("create");
    provider.listRecords.mockResolvedValue([rec(mx)]);
    expect((await planRecords("org_1", "example.com", [mx])).records[0]?.action).toBe("in-sync");
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("shows only the public MX targets and priorities without changing delivery", async () => {
    const name = "example.com";
    const inputs = [{ name, type: "MX", content: "mail.example.com", priority: 10 }] as const;
    provider.listRecords.mockResolvedValue([
      rec({ name, type: "MX", content: "primary.example.com", priority: 0, comment: "operator note" }),
      rec({ name, type: "MX", content: "backup.example.com", priority: 20, comment: null }),
    ]);
    const review = await planRecords("org_1", name, [...inputs]);
    expect(review.records).toMatchObject([{
      action: "conflict", current: "0 primary.example.com\n20 backup.example.com", priority: 10,
    }]);
    expect(JSON.stringify(review)).not.toContain("operator note");
    expect((await provisionRecords("org_1", name, [...inputs])).provisioned).toBe(false);
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("classifies an empty zone as create — nothing is there yet", async () => {
    provider.listRecords.mockResolvedValue([]);
    const out = await plan1();
    expect(out.status).toBe("matched");
    expect(out.records[0]?.action).toBe("create");
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("classifies a matching record as in-sync so apply can skip it", async () => {
    provider.listRecords.mockResolvedValue([rec({ content: "192.0.2.1" })]);
    const out = await plan1();
    expect(out.records[0]?.action).toBe("in-sync");
    expect(out.records[0]?.current).toBe("192.0.2.1");
  });

  it("turns off proxying on a mail host even when its address already matches", async () => {
    const input = [{ type: "AAAA" as const, name: "mail.example.com", content: "2001:db8::1", proxied: false }];
    provider.listRecords.mockResolvedValue([rec({ ...input[0], proxied: true })]);
    expect((await planRecords("org_1", "example.com", input)).records[0]?.action).toBe("update");
    expect(provider.upsertRecord).not.toHaveBeenCalled();
    expect((await provisionRecords("org_1", "example.com", input)).provisioned).toBe(true);
    expect(provider.upsertRecord).toHaveBeenCalled();
  });

  it("classifies our own stale record as update — safe to rewrite in place", async () => {
    provider.listRecords.mockResolvedValue([rec({ content: "192.0.2.99" })]);
    const out = await plan1();
    expect(out.records[0]?.action).toBe("update");
    expect(out.records[0]?.current).toBe("192.0.2.99");
  });

  it("classifies a single foreign record as adopt — a consented repoint", async () => {
    provider.listRecords.mockResolvedValue([
      rec({ content: "192.0.2.99", comment: undefined }),
    ]);
    const out = await plan1();
    expect(out.records[0]?.action).toBe("adopt");
  });

  it("classifies multiple foreign records as conflict — never silently overwritten", async () => {
    // A round-robin A set the operator maintains: apply must refuse, not pick one.
    provider.listRecords.mockResolvedValue([
      rec({ id: "a", comment: undefined, content: "192.0.2.2" }),
      rec({ id: "b", comment: undefined, content: "192.0.2.3" }),
    ]);
    const out = await plan1();
    expect(out.records[0]?.action).toBe("conflict");
  });

  it("returns 'none' with no records when no connected provider hosts the zone", async () => {
    credentialRepo.listActiveByProvider.mockResolvedValue([]);
    const out = await plan1();
    expect(out).toEqual({ status: "none", records: [] });
    expect(provider.listRecords).not.toHaveBeenCalled();
  });

  it("drops value-less records — there is nothing to plan for an unknown target", async () => {
    const out = await planRecords("org_1", "app.example.com", [
      { type: "CNAME", name: "app.example.com", content: "" },
    ]);
    expect(out).toEqual({ status: "none", records: [] });
    expect(provider.findZone).not.toHaveBeenCalled();
  });

  it("collapses an auth failure during the check to 'unauthorized', not a half-plan", async () => {
    provider.listRecords.mockRejectedValue(new DnsApiError("cloudflare", 401, "Invalid token"));
    credentialRepo.markInvalid.mockResolvedValue(undefined);
    const out = await plan1();
    expect(out.status).toBe("unauthorized");
    expect(out).toMatchObject({ credentialId: "dns_1", provider: "cloudflare" });
    expect(out.records).toEqual([]);
  });

  it("names and marks invalid the credential the zone lookup rejected", async () => {
    // The dashboard reconnects exactly this credential, so it must be in the result.
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 401, "Invalid token"));
    const out = await plan1();
    expect(out).toMatchObject({
      status: "unauthorized",
      credentialId: "dns_1",
      provider: "cloudflare",
      records: [],
    });
    expect(credentialRepo.markInvalid).toHaveBeenCalledWith("org_1", "dns_1", expect.any(String));
  });
});

describe("provisionRecords", () => {
  beforeEach(() => {
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    // Default: the zone is empty, so every desired record classifies as "create"
    // and reaches the check-before-set upsert. Cases that need an existing record
    // override this per-test.
    provider.listRecords.mockResolvedValue([]);
  });

  it("skips a record already in place instead of rewriting it", async () => {
    provider.listRecords.mockResolvedValue([rec({ content: "192.0.2.1" })]);

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1" },
    ]);

    expect(provider.upsertRecord).not.toHaveBeenCalled();
    expect(out.records[0]).toMatchObject({ outcome: "skipped", action: "in-sync" });
    // Idempotent apply is still a success: everything the operator asked for is live.
    expect(out.provisioned).toBe(true);
  });

  it("REFUSES a conflict rather than clobbering records it does not own", async () => {
    provider.listRecords.mockResolvedValue([
      rec({ id: "a", comment: undefined, content: "192.0.2.2" }),
      rec({ id: "b", comment: undefined, content: "192.0.2.3" }),
    ]);

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1" },
    ]);

    expect(provider.upsertRecord).not.toHaveBeenCalled();
    expect(out.records[0]).toMatchObject({ outcome: "failed", action: "conflict" });
    expect(out.provisioned).toBe(false);
  });

  it("writes every desired record and reports provisioned", async () => {
    provider.upsertRecord.mockResolvedValue(rec());

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1" },
      { type: "TXT", name: "_openship-challenge.app.example.com", content: "tok" },
    ]);

    expect(provider.upsertRecord).toHaveBeenCalledTimes(2);
    expect(out.provisioned).toBe(true);
    expect(out.records.every((r) => r.outcome === "applied")).toBe(true);
  });

  it("skips a record whose value is unknown rather than writing an empty one", async () => {
    provider.upsertRecord.mockResolvedValue(rec());

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "CNAME", name: "app.example.com", content: "" },
      { type: "TXT", name: "_openship-challenge.app.example.com", content: "tok" },
    ]);

    expect(provider.upsertRecord).toHaveBeenCalledTimes(1);
    expect(out.records[0]?.outcome).toBe("skipped");
  });

  it("ATTEMPTS every record even after one is rejected", async () => {
    // One bad value must not suppress the ownership TXT that would let the
    // domain verify.
    provider.upsertRecord
      .mockRejectedValueOnce(new DnsApiError("cloudflare", 400, "Content invalid"))
      .mockResolvedValueOnce(rec());

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "not-an-ip" },
      { type: "TXT", name: "_openship-challenge.app.example.com", content: "tok" },
    ]);

    expect(provider.upsertRecord).toHaveBeenCalledTimes(2);
    expect(out.provisioned).toBe(false);
    expect(out.records.map((r) => r.outcome)).toEqual(["failed", "applied"]);
    // A partial write is reportable, not indistinguishable from "nothing happened".
    expect(out.reason).toContain("1 of 2");
  });

  it("marks the credential invalid when the provider rejects the token", async () => {
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 401, "Rejected"));
    credentialRepo.markInvalid.mockResolvedValue(undefined);

    const out = await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1" },
    ]);

    expect(credentialRepo.markInvalid).toHaveBeenCalledWith(
      "org_1",
      "dns_1",
      expect.stringContaining("rejected"),
    );
    expect(out.provisioned).toBe(false);
  });

  it("does NOT mark a credential invalid when the provider was merely unreachable", async () => {
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 503, "Bad gateway"));

    await provisionRecords("org_1", "app.example.com", [
      { type: "A", name: "app.example.com", content: "192.0.2.1" },
    ]);

    expect(credentialRepo.markInvalid).not.toHaveBeenCalled();
  });

  it("does not reject when marking the credential invalid fails", async () => {
    provider.findZone.mockRejectedValue(new DnsApiError("cloudflare", 401, "nope"));
    credentialRepo.markInvalid.mockRejectedValue(new Error("db gone"));

    await expect(
      provisionRecords("org_1", "app.example.com", [
        { type: "A", name: "app.example.com", content: "192.0.2.1" },
      ]),
    ).resolves.toMatchObject({ provisioned: false });
  });
});

describe("releaseRecords", () => {
  it("releases owned records after the zone is no longer delegated", async () => {
    registered.names = ["digitalocean"];
    credentialRepo.listActiveByProvider.mockResolvedValue([
      row({ id: "dns_do", provider: "digitalocean" }),
    ]);
    doProvider.findZone.mockResolvedValue({
      id: "example.com",
      name: "example.com",
      status: "pending",
    });
    doProvider.listRecords.mockResolvedValue([
      rec({ id: "owned", comment: OPENSHIP_RECORD_COMMENT }),
      rec({ id: "foreign", comment: undefined }),
    ]);
    doProvider.deleteRecord.mockResolvedValue(undefined);

    const out = await releaseRecords("org_1", "app.example.com", null);
    expect(out).toEqual({ deleted: 1 });
    expect(doProvider.deleteRecord).toHaveBeenCalledExactlyOnceWith(
      { apiToken: "cf-token" },
      "example.com",
      "owned",
    );
  });

  beforeEach(() => credentialRepo.listActiveByProvider.mockResolvedValue([row()]));

  it("deletes ONLY records carrying our ownership marker", async () => {
    // The apex of a custom domain IS the zone apex. Name-matching alone would
    // take the operator's MX and SPF with it.
    provider.listRecords.mockResolvedValue([
      rec({ id: "rec_ours", name: "example.com", type: "A", comment: OPENSHIP_RECORD_COMMENT }),
      rec({ id: "managed_mx", name: "example.com", type: "MX" }),
      rec({ id: "managed_spf", name: "example.com", type: "TXT" }),
      rec({ id: "other_route", name: "www.example.com" }),
      rec({ id: "rec_mx", type: "MX", comment: undefined, content: "mail.example.com" }),
      rec({ id: "rec_spf", type: "TXT", comment: "operator's SPF", content: "v=spf1 -all" }),
    ]);
    provider.deleteRecord.mockResolvedValue(undefined);

    const out = await releaseRecords("org_1", "example.com", null);

    expect(out.deleted).toBe(1);
    expect(provider.deleteRecord).toHaveBeenCalledTimes(1);
    expect(provider.deleteRecord).toHaveBeenCalledWith(expect.anything(), "zone_1", "rec_ours");
  });

  it("deletes nothing when the zone holds only the operator's records", async () => {
    provider.listRecords.mockResolvedValue([rec({ id: "rec_mx", comment: undefined })]);

    const out = await releaseRecords("org_1", "example.com", null);

    expect(out.deleted).toBe(0);
    expect(provider.deleteRecord).not.toHaveBeenCalled();
  });

  it("keeps a hostname claimed by another domain during provider lookup", async () => {
    provider.listRecords.mockResolvedValue([rec()]);
    findByHostname.mockResolvedValueOnce({ id: "new-domain" });
    expect(await releaseRecords("org_1", "app.example.com", null)).toEqual({ deleted: 0 });
    expect(provider.deleteRecord).not.toHaveBeenCalled();
  });

  it("releases the route and only its proof TXT for the current domain", async () => {
    const challenge = "_openship-challenge.app.example.com";
    provider.listRecords.mockResolvedValueOnce([rec({ type: "AAAA" })]).mockResolvedValueOnce([
      rec({ name: challenge, type: "TXT", id: "proof" }),
      rec({ name: challenge, type: "A", id: "unrelated" }),
    ]);
    findByHostname.mockResolvedValue({ id: "current-domain" });
    expect(await releaseRecords("org_1", "app.example.com", "current-domain")).toEqual({ deleted: 2 });
    expect(provider.deleteRecord.mock.calls.map(call => call[2])).toEqual(["rec_1", "proof"]);
  });

  it("reports a reason instead of throwing when the provider is unreachable", async () => {
    // A domain must stay removable from Openship when Cloudflare is down.
    provider.listRecords.mockRejectedValue(new DnsApiError("cloudflare", 503, "unavailable"));

    const out = await releaseRecords("org_1", "example.com", null);

    expect(out.deleted).toBe(0);
    expect(out.reason).toContain("503");
  });

  it("prunes orphaned ownership markers without counting them or failing on them", async () => {
    registered.names = ["digitalocean"];
    credentialRepo.listActiveByProvider.mockResolvedValue([
      row({ id: "dns_do", provider: "digitalocean" }),
    ]);
    doProvider.findZone.mockResolvedValue({
      id: "example.com",
      name: "example.com",
      status: "active",
    });
    doProvider.listRecords
      .mockResolvedValueOnce([rec({ id: "rec_ours", name: "example.com" })])
      .mockResolvedValueOnce([rec({ id: "proof", type: "TXT", name: "_openship-challenge.example.com" })]);
    doProvider.deleteRecord.mockResolvedValue(undefined);
    doProvider.pruneOrphanedMarkers.mockRejectedValueOnce(
      new DnsApiError("digitalocean", 429, "Rate limited"),
    );

    const out = await releaseRecords("org_1", "example.com", null);

    expect(out).toEqual({ deleted: 2 });
    expect(doProvider.pruneOrphanedMarkers).toHaveBeenCalledTimes(2);
    expect(doProvider.pruneOrphanedMarkers).toHaveBeenCalledWith(
      expect.anything(),
      "example.com",
      "_openship-challenge.example.com",
    );
  });

  it("is a no-op when no connected provider hosts the zone", async () => {
    provider.findZone.mockResolvedValue(null);

    const out = await releaseRecords("org_1", "example.com", null);

    expect(out).toEqual({ deleted: 0 });
    expect(provider.listRecords).not.toHaveBeenCalled();
  });
});

describe("applying a reviewed project DNS plan", () => {
  const host = "app.example.com";
  const scope = { domainId: "domain-a", userId: "user-a", serverId: "server-a" };
  const desired = [{ type: "A" as const, name: host, content: "192.0.2.20" }];
  async function preview() {
    credentialRepo.findById.mockResolvedValue(row());
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    provider.listRecords.mockResolvedValue([rec()]);
    const plan = await planRecords("org_1", host, desired, scope);
    expect(plan).toMatchObject({
      credentialId: "dns_1",
      credentialName: "Cloudflare production",
      zoneId: "zone_1",
    });
    return plan.planId!;
  }

  it("binds the user, workspace, domain and server and consumes a preview once", async () => {
    const id = await preview();
    for (const change of [{ domainId: "other" }, { userId: "other" }, { serverId: "other" }]) {
      await expect(
        applyReviewedRecords("org_1", host, desired, { ...scope, ...change }, id),
      ).rejects.toMatchObject({ code: "DNS_PLAN_STALE" });
    }
    await expect(applyReviewedRecords("org_2", host, desired, scope, id)).rejects.toMatchObject({
      code: "DNS_PLAN_STALE",
    });
    expect(provider.upsertRecord).not.toHaveBeenCalled();
    const results = await Promise.allSettled([
      applyReviewedRecords("org_1", host, desired, scope, id),
      applyReviewedRecords("org_1", host, desired, scope, id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(credentialRepo.findById).toHaveBeenCalledWith("org_1", "dns_1");
    expect(provider.upsertRecord).toHaveBeenCalledExactlyOnceWith(
      { apiToken: "cf-token" },
      "zone_1",
      desired[0],
      expect.any(String),
    );
  });

  it("checks the full hostname again under the credential lock before switching a server route", async () => {
    const { inspectDnsRoute } = await import("@repo/platform/engine/modules/dns/route-review");
    credentialRepo.findById.mockResolvedValue(row());
    const previous = rec({ id: "web", type: "CNAME", name: host, content: "previous.example.net", comment: "" });
    let all = [previous];
    provider.listRecords.mockImplementation(async (_c, _z, filter) =>
      filter?.type ? all.filter(record => record.type === filter.type) : all,
    );
    const prepare = async () => (await planRecords("org_1", host, desired, scope, "dns_1")).planId!;
    const { replacement } = await inspectDnsRoute("org_1", "dns_1", host, "A");
    expect(replacement).toHaveLength(64);
    await expect(applyReviewedRecords("org_1", host, desired, scope, await prepare(), {})).rejects.toMatchObject({ code:"DNS_PLAN_STALE" });
    const stale = await prepare();
    all = [{ ...previous, content:"changed.example.net" }];
    await expect(applyReviewedRecords("org_1", host, desired, scope, stale, {replacement})).rejects.toMatchObject({ code:"DNS_PLAN_STALE" });
    expect(provider.replaceTrafficType).not.toHaveBeenCalled();
    all = [previous];
    const result = await applyReviewedRecords("org_1", host, desired, scope, await prepare(), {replacement});
    expect(result.provisioned).toBe(true);
    expect(provider.replaceTrafficType).toHaveBeenCalledExactlyOnceWith({apiToken:"cf-token"}, "zone_1", previous, desired[0]);
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it("reports partial writes and stops if provider state changes mid-apply", async () => {
    const inputs = [
      desired[0],
      { ...desired[0], name: "two.example.com" },
      { ...desired[0], name: "three.example.com" },
    ];
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    credentialRepo.findById.mockResolvedValue(row());
    provider.listRecords.mockResolvedValue([]);
    const plan = await planRecords("org_1", host, inputs, scope);
    provider.upsertRecord.mockResolvedValueOnce(rec()).mockRejectedValueOnce(staleDnsPlan());
    const result = await applyReviewedRecords("org_1", host, inputs, scope, plan.planId!);
    expect(result.provisioned).toBe(false);
    expect(result.records.map((row) => row.outcome)).toEqual(["applied", "failed", "skipped"]);
    expect(provider.upsertRecord).toHaveBeenCalledTimes(2);
  });

  it("requires a fresh review after ten minutes", async () => {
    const id = await preview();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 601_000);
    try {
      await expect(applyReviewedRecords("org_1", host, desired, scope, id)).rejects.toMatchObject({
        code: "DNS_PLAN_STALE",
      });
      expect(provider.upsertRecord).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ["findZone", 403],
    ["listRecords", 401],
    ["findZone", 429],
    ["listRecords", 503],
  ] as const)("reports %s provider failures (%i) without writing", async (method, status) => {
    const id = await preview();
    provider[method].mockRejectedValueOnce(
      new DnsApiError("cloudflare", status, "Provider check failed"),
    );
    const result = await applyReviewedRecords("org_1", host, desired, scope, id);
    expect(result).toMatchObject({
      provisioned: false,
      reason: expect.stringContaining(String(status)),
      records: [],
    });
    expect(credentialRepo.markInvalid).toHaveBeenCalledTimes(
      status === 401 ? 1 : 0,
    );
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "checks successive TXT appends against only its own writes (external change: %s)",
    async (drift) => {
      const inputs = ["one", "two"].map((content) => ({
        type: "TXT" as const,
        name: host,
        append: true as const,
        content,
      }));
      const original = (id: string) => ({ ...rec(), type: "TXT" as const, id, content: id });
      const existing = [original("old-a"), original("old-b")];
      credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
      credentialRepo.findById.mockResolvedValue(row());
      provider.listRecords.mockImplementation(async () => [...existing]);
      const plan = await planRecords("org_1", host, inputs, scope);
      existing.reverse();
      const write = async (
        _credentials: unknown,
        _zone: string,
        input: (typeof inputs)[number],
        snapshot: string,
      ) => {
        checkDnsRecordSnapshot(existing, snapshot);
        const saved = original(input.content);
        existing.push(saved);
        if (drift && input.content === "one") existing.push(original("external"));
        return saved;
      };
      provider.upsertRecord.mockImplementationOnce(write).mockImplementationOnce(write);
      const result = await applyReviewedRecords("org_1", host, inputs, scope, plan.planId!);
      expect(result.records.map((r) => r.outcome)).toEqual([
        "applied",
        drift ? "failed" : "applied",
      ]);
      expect(existing.map((r) => r.content)).toEqual([
        "old-b",
        "old-a",
        "one",
        drift ? "external" : "two",
      ]);
    },
  );

  it("checks the last record before sending the first write", async () => {
    const inputs = [
      ...desired,
      { type: "TXT" as const, name: "_openship.example.com", content: "proof" },
    ];
    credentialRepo.listActiveByProvider.mockResolvedValue([row()]);
    credentialRepo.findById.mockResolvedValue(row());
    provider.listRecords.mockResolvedValue([]);
    const plan = await planRecords("org_1", host, inputs, scope);
    provider.listRecords.mockResolvedValueOnce([]).mockResolvedValueOnce([rec({ id: "external" })]);
    await expect(
      applyReviewedRecords("org_1", host, inputs, scope, plan.planId!),
    ).rejects.toMatchObject({ code: "DNS_PLAN_STALE" });
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });

  it.each([
    "credential removed",
    "credential rotated",
    "zone",
    "record ID",
    "proxy setting",
    "desired value",
  ])("refuses %s drift before writing anything", async (change) => {
    const id = await preview();
    if (change === "credential removed") {
      credentialRepo.findById.mockResolvedValue(undefined);
      credentialRepo.listActiveByProvider.mockResolvedValue([row({ id: "replacement" })]);
    }
    if (change === "credential rotated")
      credentialRepo.findById.mockResolvedValue(row({ secretsEnc: 'enc1:{"apiToken":"new"}' }));
    if (change === "zone")
      provider.findZone.mockResolvedValue({ id: "zone_2", name: "example.com", status: "active" });
    if (change === "record ID") provider.listRecords.mockResolvedValue([rec({ id: "recreated" })]);
    if (change === "proxy setting")
      provider.listRecords.mockResolvedValue([rec({ proxied: true })]);
    const inputs =
      change === "desired value" ? [{ ...desired[0], content: "192.0.2.21" }] : desired;
    await expect(applyReviewedRecords("org_1", host, inputs, scope, id)).rejects.toMatchObject({
      code: "DNS_PLAN_STALE",
    });
    expect(provider.upsertRecord).not.toHaveBeenCalled();
  });
});
