import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { cloudFrontTraffic } from "./traffic";

const options = {
  roleArn: "arn:aws:iam::123456789012:role/test",
  externalId: "tenant",
  region: "eu-west-1",
};
const domain = "assigned.cloudfront.net";
const from = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const stack = {
  StackId: "owned-stack",
  Tags: [{ Key: "openship:project", Value: "project" }],
  Outputs: [{ OutputKey: "Domain", OutputValue: domain }],
};
const currentStack = {
  ...stack,
  Outputs: [...stack.Outputs, { OutputKey: "DistributionId", OutputValue: "E123" }],
};
afterEach(() => vi.restoreAllMocks());

it("uses the verified site's distribution ID without requiring DescribeStackResource", async () => {
  const cf = vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async () => ({
    Stacks: [currentStack],
  }));
  const cw = vi.spyOn(CloudWatchClient.prototype, "send").mockImplementation(async () => ({
    MetricDataResults: [
      { Id: "requests", StatusCode: "Complete", Timestamps: [new Date(from)], Values: [3] },
      { Id: "download", StatusCode: "Complete", Timestamps: [new Date(from)], Values: [123] },
      { Id: "upload", StatusCode: "Complete", Timestamps: [new Date(from)], Values: [45] },
    ],
  }));
  await expect(
    cloudFrontTraffic(options, "project", domain, from, from + 3_600_000),
  ).resolves.toEqual([{ timestamp: from / 1000, requests: 3, download: 123, upload: 45 }]);
  expect(cf).toHaveBeenCalledTimes(1);
  expect(cw.mock.calls[0][0].input).toMatchObject({
    MetricDataQueries: ["Requests", "BytesUploaded", "BytesDownloaded"].map(MetricName => ({
      MetricStat: {
        Metric: {
          MetricName,
          Dimensions: [
            { Name: "DistributionId", Value: "E123" },
            { Name: "Region", Value: "Global" },
          ],
        },
      },
    })),
  });
});

it("resolves older stacks without a distribution output and aggregates paginated metrics by hour", async () => {
  const cf = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockImplementationOnce(async () => ({ Stacks: [stack] }))
    .mockImplementationOnce(async () => ({
      StackResourceDetail: {
        PhysicalResourceId: "E123",
        ResourceType: "AWS::CloudFront::Distribution",
      },
    }));
  const series = (Id: string, value: number) => ({
    Id,
    StatusCode: "Complete",
    Values: [value],
    Timestamps: [new Date(from)],
  });
  const cw = vi
    .spyOn(CloudWatchClient.prototype, "send")
    .mockImplementationOnce(async () => ({
      MetricDataResults: [series("requests", 7), series("download", 110)],
      NextToken: "next",
    }))
    .mockImplementationOnce(async () => ({ MetricDataResults: [series("upload", 12)] }));
  await expect(
    cloudFrontTraffic(options, "project", domain, from, from + 3600000),
  ).resolves.toEqual([{ timestamp: from / 1000, requests: 7, download: 110, upload: 12 }]);
  expect(cf.mock.calls[1][0].input).toEqual({
    StackName: stack.StackId,
    LogicalResourceId: "Distribution",
  });
  expect(await (cw.mock.contexts[0] as CloudWatchClient).config.region()).toBe("us-east-1");
  expect(cw.mock.calls[0][0].input).toMatchObject({
    MetricDataQueries: [
      {
        Id: "requests",
        MetricStat: {
          Stat: "Sum",
          Metric: {
            Namespace: "AWS/CloudFront",
            MetricName: "Requests",
            Dimensions: [
              { Name: "DistributionId", Value: "E123" },
              { Name: "Region", Value: "Global" },
            ],
          },
        },
      },
      { Id: "upload" },
      { Id: "download" },
    ],
  });
  expect(cw.mock.calls[1][0].input).toHaveProperty("NextToken", "next");
});

it("never queries metrics for a different project's stack or an unrelated hostname", async () => {
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async () => ({
    Stacks: [currentStack],
  }));
  const cw = vi.spyOn(CloudWatchClient.prototype, "send");
  await expect(cloudFrontTraffic(options, "other", domain, from, from + 1000)).rejects.toThrow(
    "ownership",
  );
  await expect(
    cloudFrontTraffic(options, "project", "other.example", from, from + 1000),
  ).rejects.toThrow("does not match");
  expect(cw).not.toHaveBeenCalled();
});
