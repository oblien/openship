import { expect, it } from "vitest";
import { matchingManagedDestination } from "./managed-release";

const awsRelease = { kind: "compose", credentialId: "first", region: "us-east-1" } as const;
const cloudflareRelease = { kind: "node", credentialId: "second" } as const;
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
