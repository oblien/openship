import { expect, it } from "vitest";
import { availableAwsBuildMachines, awsBuildMachine, awsDestinationReady } from "./aws-release";

it("resolves on-demand hardware for the release image", () => {
  expect(availableAwsBuildMachines("static", "us-east-1").map((m) => m.size)).toEqual([
    "small",
    "medium",
    "large",
    "xlarge",
    "2xlarge",
  ]);
  expect(awsBuildMachine("xlarge", "node")).toMatchObject({
    vcpus: 32,
    memoryGiB: 64,
    diskGB: 256,
  });
  expect(awsBuildMachine("2xlarge", "static")).toMatchObject({
    vcpus: 72,
    memoryGiB: 144,
    diskGB: 824,
  });
});

it("checks region and image availability on stored destinations, including the default", () => {
  const dest = { kind: "node" as const, region: "eu-west-1", credentialId: "account" };
  expect(awsDestinationReady(dest)).toBe(true);
  expect(awsDestinationReady({ ...dest, kind: "static", region: "eu-south-1", buildSize: "2xlarge" })).toBe(false);
  expect(awsDestinationReady({ ...dest, region: "eu-south-1" })).toBe(false);
  expect(awsDestinationReady({ ...dest, region: "eu-fake-1", kind: "static" })).toBe(false);
  expect(awsDestinationReady({ ...dest, region: "eu-central-2" })).toBe(false);
  expect(
    awsDestinationReady({ ...dest, kind: "static", region: "eu-central-2", buildSize: "2xlarge" }),
  ).toBe(true);
});
