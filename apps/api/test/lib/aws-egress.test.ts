import { afterEach, beforeEach, expect, it, vi } from "vitest";

const releases = vi.hoisted(() => vi.fn());
vi.mock("@repo/adapters/compute", async (original) => ({
  ...(await original<typeof import("@repo/adapters/compute")>()),
  awsManagedReleases: releases,
}));

const arn = "arn:aws:lambda:us-east-1:123456789012:network-connector:nc-example:1";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("OPENSHIP_AWS_EGRESS_ORGANIZATION_ID", "org_one");
  vi.stubEnv("OPENSHIP_AWS_EGRESS_PROJECT_ID", "proj_one");
  vi.stubEnv("OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN", arn);
});

afterEach(() => {
  vi.unstubAllEnvs();
  releases.mockClear();
});

it.each([
  ["OPENSHIP_AWS_EGRESS_ORGANIZATION_ID", undefined],
  ["OPENSHIP_AWS_EGRESS_PROJECT_ID", undefined],
  ["OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN", undefined],
  ["OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN", arn.slice(0, -2)],
] as const)("rejects missing or invalid %s at startup", async (key, value) => {
  vi.stubEnv(key, value);
  await expect(import("@repo/platform/engine/config/env")).rejects.toThrow(/OPENSHIP_AWS_EGRESS/);
});

it("passes the controller grant only to the configured organization", async () => {
  const { cloudAccount } = await import("@repo/platform/engine/modules/credentials/cloud-account");
  for (const org of ["org_one", "org_two"]) {
    const account = cloudAccount("aws", org, {
      roleArn: "arn:aws:iam::123456789012:role/Deploy",
    }, {}, "us-east-1");
    if (account.provider !== "aws") throw new Error("Expected the AWS adapter");
    account.releases();
  }
  expect(releases.mock.calls.map(([, grant]) => grant)).toEqual([
    { projectId: "proj_one", arn },
    undefined,
  ]);
});
