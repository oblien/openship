import { afterEach, expect, it, vi } from "vitest";
import {
  hostingDns, publishCertificateProof,
  releaseHostingDns,
} from "@repo/platform/engine/modules/dns/hosting-domain-dns";
import { DnsApiError } from "@repo/platform/engine/modules/dns/types";
import { inspectDnsRoute } from "@repo/platform/engine/modules/dns/route-review";
import { cloudflareDnsProvider } from "@repo/platform/engine/modules/dns/providers/cloudflare.provider";

const { lookup, listCredentials, listHostedDnsRecords, saveHostedDnsRecord } = vi.hoisted(() => ({
  lookup: vi.fn(),
  listCredentials: vi.fn().mockResolvedValue([{ id: "team", status: "active", provider: "cloudflare" }]),
  listHostedDnsRecords: vi.fn().mockResolvedValue([]),
  saveHostedDnsRecord: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: { domain: { listHostedDnsRecords, saveHostedDnsRecord } },
  withAdvisoryLock: (_key: string, run: () => unknown) => run(),
}));
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", () => ({
  resolveDnsManager: lookup,
  listCredentials,
}));
const host = "site.example.com";
const site = { domain: "assigned.cloudfront.net", pending: false };
function fixture(records: object[], credentialId = "team") {
  const provider = {
    ...cloudflareDnsProvider,
    listRecords: vi.fn().mockResolvedValue(records),
    replaceTrafficType: vi.fn(async (_credentials, _zone, oldRecord, input) => ({ ...oldRecord, ...input })),
    upsertRecord: vi.fn(async (_credentials, _zone, input) => ({ ...input, proxied: false })),
    createRecord: vi.fn().mockImplementation(async (_c, zoneId, input) => ({ ...input, zoneId, id: "created" })),
    deleteRecord: vi.fn(),
  };
  lookup.mockResolvedValue({
    status: "matched",
    manager: {
      provider,
      credentialId, revision: "v1",
      credentials: {},
      zone: { name: "example.com", id: "zone", accountId: "account" },
    },
  });
  return provider;
}
afterEach(() => vi.clearAllMocks());
it("offers rules only on a matching proxied record and preserves the operator's proxy choice", async () => {
  const record = { name: host, type: "CNAME", content: site.domain };
  const provider = fixture([record]);
  await expect(hostingDns("org", "id", site, host, true, true)).resolves.toMatchObject({
    state: "configured",
    canCreate: false,
    rulesUrl: undefined,
  });
  provider.listRecords.mockResolvedValue([{ ...record, proxied: true }]);
  await expect(hostingDns("org", "id", site, host, false, false)).resolves.toMatchObject({
    rulesUrl: "https://dash.cloudflare.com/account/example.com/rules/overview",
  });
  expect(provider.createRecord).not.toHaveBeenCalled();
});
it("creates a missing record only on request, after propagation, and never replaces competing records", async () => {
  const provider = fixture([]);
  await expect(hostingDns("org", "id", site, host, false, false)).resolves.toMatchObject({
    state: "missing",
    canProxy: true,
    canCreate: true,
  });
  await expect(
    hostingDns("org", "id", { ...site, pending: true }, host, true, true),
  ).rejects.toThrow();
  expect(provider.createRecord).not.toHaveBeenCalled();
  await expect(hostingDns("org", "id", site, host, true, true)).resolves.toMatchObject({
    state: "configured",
    rulesUrl: expect.any(String),
  });
  expect(provider.createRecord).toHaveBeenCalledWith({}, "zone", {
    name: host,
    type: "CNAME",
    content: site.domain,
    proxied: true,
    comment: "Managed by OpenShip project id",
  });
  provider.listRecords.mockResolvedValue([{ name: host, type: "A", content: "192.0.2.2" }]);
  await expect(hostingDns("org", "id", site, host, true, true)).rejects.toThrow();
  expect(provider.createRecord).toHaveBeenCalledTimes(1);
});
it("offers external instructions and refuses writes when no zone can be resolved", async () => {
  lookup.mockResolvedValue({ status: "none" });
  await expect(hostingDns("org", "id", site, "example.co.uk", false, false)).resolves.toMatchObject(
    { state: "manual", record: "ALIAS", canCreate: false },
  );
  lookup.mockResolvedValue({ status: "unavailable", reason: "Rate limited" });
  await expect(hostingDns("org", "id", site, host, true, false)).rejects.toThrow("Rate limited");
});
it("cleans up only this project's record still pointing at its distribution", async () => {
  const record = {
    name: host,
    type: "CNAME",
    content: site.domain,
    comment: "Managed by OpenShip project id",
  };
  const provider = fixture([
    { ...record, id: "created" },
    { ...record, id: "manual", comment: "" },
    { ...record, id: "changed", content: "other.example.cloud" },
  ]);
  await releaseHostingDns("org", "id", site.domain, [host]);
  expect(provider.deleteRecord.mock.calls).toEqual([[{}, "zone", "created"]]);
});

it.each([true, false])("identifies a Cloudflare edge only for a matching proxied record (%s)", async proxied => {
  fixture([{ name: host, type: "CNAME", content: site.domain, proxied }]);
  expect((await hostingDns("org", "project", site, host, false, false)).proxy).toBe(proxied ? "cloudflare" : undefined);
  fixture([{ name: host, type: "CNAME", content: "other.example", proxied: true }]);
  expect((await hostingDns("org", "project", site, host, false, false)).proxy).toBeUndefined();
});

it("writes the ACM proof and traffic record only through the selected account", async () => {
  const provider = fixture([], "dns-2");
  await publishCertificateProof("org", host, "dns-2", "_abc." + host, "_abc.acm-validations.aws");
  await hostingDns("org", "proj", site, host, true, false, "dns-2");
  expect(lookup.mock.calls.slice(0, 2)).toEqual([["org", host, { credentialId: "dns-2" }], ["org", host, { credentialId: "dns-2" }]]);
  expect(lookup).toHaveBeenLastCalledWith("org", "example.com", {
    review: { credentialId: "dns-2", revision: "v1", provider: "cloudflare" }, zoneId: "zone",
  });
  expect(saveHostedDnsRecord).toHaveBeenCalledExactlyOnceWith({
    organizationId: "org", projectId: "proj", hostname: host, credentialId: "dns-2",
    provider: "cloudflare", zoneId: "zone", zoneName: "example.com", recordId: "created", target: site.domain,
  });
  expect(provider.createRecord.mock.calls.map(call => call[2].name)).toEqual(["_abc." + host, host]);
  provider.listRecords.mockResolvedValue([{ type: "CNAME", content: "someone.example", proxied: false }]);
  await expect(publishCertificateProof("org", host, "dns-2", "_abc." + host, "_abc.acm-validations.aws")).rejects.toThrow("conflicting");
  expect(provider.createRecord).toHaveBeenCalledTimes(2);
});

it("reviews a selected account without writes and replaces exactly the record approved after CloudFront is ready", async () => {
  const record = { id: "old", name: host, type: "A", content: "192.0.2.31", ttl: 300, proxied: true };
  const provider = fixture([record, { type: "TXT", name: host, content: "unrelated" }]);
  const review = await inspectDnsRoute("org", "team", host, "CNAME");
  expect(review).toEqual({ records: [{ type: "A", target: "192.0.2.31" }], replacement: expect.any(String) });
  expect(provider.replaceTrafficType).not.toHaveBeenCalled();
  await expect(hostingDns("org", "project", { ...site, pending: true }, host, true, false, "team", review.replacement)).rejects.toThrow();
  expect(provider.replaceTrafficType).not.toHaveBeenCalled();
  await expect(hostingDns("org", "project", site, host, true, false, "team", review.replacement)).resolves.toMatchObject({ state: "configured", proxy: "cloudflare" });
  expect(provider.replaceTrafficType).toHaveBeenCalledExactlyOnceWith({}, "zone", record, { name: host, type: "CNAME", content: site.domain });
  expect(provider.createRecord).not.toHaveBeenCalled();
});

it("refuses stale, multiple, or removed records and permits an idempotent retry after a cutover", async () => {
  const record = { id: "previous", type: "CNAME", name: host, content: "old.example.net", ttl: 300 };
  const provider = fixture([record]);
  const { replacement } = await inspectDnsRoute("org", "team", host, "CNAME");
  expect(replacement).toHaveLength(64);
  for (const records of [[{ ...record, content: "new.example.net" }], [{ ...record, ttl: 30 }], [], [record, { ...record, id: "second" }]]) {
    provider.listRecords.mockResolvedValue(records);
    await expect(hostingDns("org", "project", site, host, true, false, "team", replacement)).rejects.toThrow();
  }
  expect(provider.upsertRecord).not.toHaveBeenCalled();
  provider.listRecords.mockResolvedValue([record]);
  await hostingDns("org", "project", site, host, true, false, "team", replacement);
  expect(provider.upsertRecord).toHaveBeenCalledExactlyOnceWith({}, "zone",
    { name: host, type: "CNAME", content: site.domain, ttl: record.ttl }, expect.any(String));
  provider.listRecords.mockResolvedValue([{ ...record, content: site.domain }]);
  await hostingDns("org", "project", site, host, true, false, "team", replacement);
  expect(provider.upsertRecord).toHaveBeenCalledTimes(1);
});

it.each([401, 403, 429, 503])("classifies DNS record access failures without invalidating another zone (%s)", async status => {
  const provider = fixture([]);
  provider.listRecords.mockRejectedValueOnce(new DnsApiError("cloudflare", status, "upstream failure"));
  await expect(inspectDnsRoute("org", "team", host, "CNAME")).rejects.toMatchObject({
    code: status === 401 ? "CONNECTION_RECONNECT_REQUIRED" : status === 403 ? "DNS_ZONE_ACCESS_DENIED" : "DNS_API_ERROR",
  });
  expect(provider.createRecord).not.toHaveBeenCalled();
  expect(provider.replaceTrafficType).not.toHaveBeenCalled();
});

const saved = {
  organizationId: "org", projectId: "id", hostname: host, credentialId: "selected", provider: "cloudflare",
  zoneId: "zone", zoneName: "example.com", recordId: "created", target: site.domain,
};
const marked = { id: "created", name: host, type: "CNAME", content: site.domain, comment: "Managed by OpenShip project id" };

it("checks the exact created record before undoing a failed ownership save", async () => {
  const provider = fixture([]);
  provider.listRecords.mockResolvedValueOnce([]).mockResolvedValueOnce([marked, { ...marked, id: "other" }]);
  saveHostedDnsRecord.mockRejectedValueOnce(new Error("Receipt unavailable"));
  await expect(hostingDns("org", "id", site, host, true, false)).rejects.toThrow("OpenShip could not save the DNS record");
  expect(provider.deleteRecord).toHaveBeenCalledExactlyOnceWith({}, "zone", "created");
});

it("cleans up only the pinned account, zone and record even after delegation and an alias change", async () => {
  const provider = fixture([marked, { ...marked, id: "replacement" }], "selected");
  listHostedDnsRecords.mockResolvedValueOnce([saved]);
  await releaseHostingDns("org", "id", site.domain, []);
  expect(listCredentials).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledExactlyOnceWith("org", "example.com", {
    credentialId: "selected", zoneId: "zone", allowInactiveZone: true,
  });
  expect(provider.deleteRecord).toHaveBeenCalledExactlyOnceWith({}, "zone", "created");
});

it.each([{ id: "recreated" }, { content: "changed.other.net" }, { comment: "operator" }, { type: "A" }])(
  "preserves an externally changed hosted record (%j) across repeated cleanup", async patch => {
    const provider = fixture([{ ...marked, ...patch }], "selected");
    listHostedDnsRecords.mockResolvedValueOnce([saved]).mockResolvedValueOnce([saved]);
    await releaseHostingDns("org", "id", site.domain, [host]);
    await releaseHostingDns("org", "id");
    expect(listCredentials).not.toHaveBeenCalled();
    expect(provider.deleteRecord).not.toHaveBeenCalled();
  },
);

it("stops teardown on a missing pinned credential without touching another account", async () => {
  const provider = fixture([marked]);
  listHostedDnsRecords.mockResolvedValueOnce([saved]);
  lookup.mockResolvedValueOnce({ status: "none" });
  await expect(releaseHostingDns("org", "id", site.domain, [host])).rejects.toMatchObject({ code: "HOSTING_DNS_UNAVAILABLE" });
  expect(listCredentials).not.toHaveBeenCalled();
  expect(provider.deleteRecord).not.toHaveBeenCalled();
});

it("searches legacy overlapping zones across accounts and keeps unrelated records", async () => {
  const provider = fixture([]);
  const match = await lookup();
  listCredentials.mockResolvedValueOnce(["oldest", "selected"].map(id => ({ id, status: "active", provider: "cloudflare" })));
  lookup.mockImplementation(async (_org, name, { credentialId }) => ({
    ...match, manager: { ...match.manager, credentialId, credentials: { apiToken: credentialId },
      zone: { id: name, name } },
  }));
  provider.listRecords.mockImplementation(async ({ apiToken }, zone) =>
    apiToken === "selected" && zone === "example.com" ? [marked] : [{ ...marked, comment: "operator" }]);
  await releaseHostingDns("org", "id", site.domain, [host]);
  expect(provider.deleteRecord).toHaveBeenCalledExactlyOnceWith({ apiToken: "selected" }, "example.com", "created");
});

it("limits a route removal to the exact selected hostname even with multiple saved records", async () => {
  const provider = fixture([marked], "selected");
  listHostedDnsRecords.mockResolvedValueOnce([saved, { ...saved, hostname: "another.example.com", recordId: "other" }]);
  await releaseHostingDns("org", "id", site.domain, [host], host);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(provider.deleteRecord).toHaveBeenCalledTimes(1);
  expect(provider.deleteRecord.mock.calls[0]?.[2]).toBe(marked.id);
});
