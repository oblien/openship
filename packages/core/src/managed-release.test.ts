import { expect, it } from "vitest";
import { cloudflareFrameworkIssue, matchingManagedDestination } from "./managed-release";

const awsRelease = { kind: "compose", credentialId: "first", region: "us-east-1" } as const;
const cloudflareRelease = { kind: "node", credentialId: "second" } as const;
it("keeps saved Cloudflare settings compatible with the selected framework", () => {
  const pinned = { ...cloudflareRelease, wranglerEnv: "staging" };
  expect(cloudflareFrameworkIssue(pinned, "cloudflare-worker")).toBeUndefined();
  expect(cloudflareFrameworkIssue(pinned, "cloudflare-worker", "web")).toBeUndefined();
  expect(cloudflareFrameworkIssue(pinned, "cloudflare-worker", "worker")).toMatch(/web workload/);
  expect(cloudflareFrameworkIssue(pinned, "cloudflare-worker", "static")).toMatch(/web workload/);
  expect(cloudflareFrameworkIssue(pinned, "node")).toMatch(/Wrangler/);
  expect(cloudflareFrameworkIssue({ ...cloudflareRelease, entrypoint: "index.js" }, "cloudflare-worker")).toMatch(/entry point/);
  expect(cloudflareFrameworkIssue({ ...cloudflareRelease, kind: "static" }, "cloudflare-worker")).toBeTruthy();
  expect(cloudflareFrameworkIssue(cloudflareRelease, "node")).toBeUndefined();
});

const project = { awsRelease };

it.each([
  null,
  { deployTarget: "server", awsRelease },
  { deployTarget: "cloudflare", cloudflareRelease },
  { deployTarget: "aws", awsRelease, cloudflareRelease },
  { deployTarget: "aws", awsRelease: { ...awsRelease, credentialId: "second" } },
  { deployTarget: "aws", awsRelease: { ...awsRelease, region: "us-west-2" } },
  { deployTarget: "aws", awsRelease: { ...awsRelease, kind: "node" as const } },
])("rejects a missing, ambiguous or stale hosting binding %j", (snapshot) => {
  expect(matchingManagedDestination(project, snapshot)).toBeUndefined();
});

it("allows pending build preferences without changing the identity of the live release", () => {
  const saved = { awsRelease: { ...awsRelease, buildCache: true } };
  expect(matchingManagedDestination(saved, { deployTarget: "aws", awsRelease })).toEqual({
    ...awsRelease,
    provider: "aws",
  });
});
