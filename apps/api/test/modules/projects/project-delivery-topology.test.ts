import { beforeEach, expect, it, vi } from "vitest";
import { db, schema, repos } from "@repo/db";
import { projectDeliveryTopology } from "@repo/platform/engine/modules/projects/project-delivery";
import { cloudflareDnsProvider } from "@repo/platform/engine/modules/dns/providers/cloudflare.provider";
import { seedDeployment, seedOrg, seedProject } from "../../helpers/seed";

const fixture = vi.hoisted(() => ({ dns: vi.fn(), inspect: vi.fn() }));
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", () => ({
  resolveDnsManager: fixture.dns,
}));
vi.mock("@repo/platform/engine/modules/credentials/cloud-account", () => ({
  resolveCloudAccount: async () => ({ capabilities: { provider: "aws", delivery: { inspect: fixture.inspect } } }),
}));

const domain = "example.cloudfront.net";
const alias = "app.example.org";
beforeEach(() => {
  fixture.inspect.mockReset().mockImplementation(async () => ({
    topology: { nodes: [{ id: "distribution", service: "cloudfront" }], routes: [], warnings: [] },
    domain,
    aliases: [alias],
    pending: false,
  }));
  fixture.dns.mockReset();
});

it("adds the proxy for the exact hosted alias and retains the AWS distribution when DNS cannot be inspected", async () => {
  const { organizationId } = await seedOrg();
  const dest = { kind: "static" as const, region: "us-east-1", credentialId: "fixture" };
  await db.insert(schema.credential).values({
    organizationId, id: dest.credentialId, provider: "aws-compute", name: "Topology fixture", secretsEnc: "fixture",
  });
  const project = await seedProject(organizationId);
  const dep = await seedDeployment(project, {
    status: "ready",
    url: "https://" + domain,
    meta: { awsRelease: dest, deployTarget: "aws" },
  });
  await repos.project.update(project.id, { activeDeploymentId: dep.id, awsRelease: dest });
  const records = vi
    .fn()
    .mockResolvedValue([{ name: alias, type: "CNAME", content: domain, proxied: true }]);
  fixture.dns.mockResolvedValue({
    status: "matched",
    manager: {
      provider: { ...cloudflareDnsProvider, listRecords: records },
      credentials: {},
      zone: { id: "z", name: "example.org" },
    },
  });
  const read = () => projectDeliveryTopology(organizationId, project.id);
  expect((await read()).routes).toEqual([
    { source: "proxy", target: "distribution", label: alias },
  ]);
  expect(fixture.dns).toHaveBeenCalledWith(organizationId, alias, {});
  records.mockResolvedValue([{ name: alias, type: "CNAME", content: domain, proxied: false }]);
  expect((await read()).nodes.map((n) => n.service)).toEqual(["cloudfront"]);
  records.mockRejectedValue(new Error("zone unavailable"));
  expect(await read()).toMatchObject({
    nodes: [{ id: "distribution" }],
    routes: [],
    warnings: [expect.stringContaining(alias)],
  });
});
