import { beforeEach, expect, it, vi } from "vitest";
import { hostedGeo, hostedHours } from "@repo/platform/engine/modules/analytics/hosted-traffic";

const remote = vi.hoisted(() => ({
  dns: vi.fn(),
  read: vi.fn(),
  distribution: vi.fn(),
  zone: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/credentials/cloud-account", () => ({
  resolveCloudAccount: async () => ({
    capabilities: { provider: "aws", hostingTraffic: remote.distribution },
  }),
}));
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", () => ({
  resolveDnsManager: remote.dns,
}));
vi.mock("@repo/adapters/compute", () => ({
  cloudflareZoneGeo: remote.zone,
}));
const source = {
  kind: "cloudfront",
  domain: "fixture.cloudfront.net",
  alias: "app.example.org",
  deployTarget: "aws",
  destination: { kind: "node", credentialId: "aws", region: "eu-west-1" },
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  remote.dns.mockResolvedValue({
    status: "matched",
    manager: {
      provider: { descriptor: { name: "cloudflare" }, listRecords: remote.read },
      credentials: { apiToken: "zone-token" },
      zone: { id: "zone" },
    },
  });
});

it.each([
  [false, source.alias, source.domain],
  [true, "another.example.org", source.domain],
  [true, source.alias, "retired.cloudfront.net"],
] as const)(
  "skips analytics for DNS-only or unrelated Cloudflare records",
  async (proxied, name, content) => {
    remote.read.mockResolvedValue([{ type: "CNAME", proxied, name, content }]);
    expect(await hostedGeo("org", "project", source, 1, 2, false)).toBeUndefined();
    expect(remote.zone).not.toHaveBeenCalled();
  },
);

it("uses the proxied hostname for visits and keeps distribution-wide totals separate", async () => {
  remote.read.mockResolvedValue([
    { type: "CNAME", proxied: true, name: source.alias, content: source.domain + "." },
  ]);
  remote.zone.mockResolvedValue({ visits: 9 });
  remote.distribution.mockResolvedValue([{ timestamp: 1, requests: 31, download: 900 }]);
  expect(await hostedHours("org", "project", source, 1, 2)).toEqual([
    { timestamp: 1, requests: 31, download: 900 },
  ]);
  expect(remote.distribution).toHaveBeenCalledWith("project", source.domain, 1, 2);
  expect(remote.dns).not.toHaveBeenCalled();
  expect(await hostedGeo("org", "project", source, 1, 2, false)).toEqual({ visits: 9 });
  expect(remote.zone).toHaveBeenCalledWith("zone-token", "zone", source.alias, 1, 2, false);
});
