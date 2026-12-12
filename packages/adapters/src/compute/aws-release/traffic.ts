import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName } from "./remove";
import { publishedSiteStack, siteDistributionId } from "./stacks";

const metrics = {
  requests: "Requests",
  upload: "BytesUploaded",
  download: "BytesDownloaded",
} as const;
type TrafficHour = { timestamp: number; requests: number; upload: number; download: number };

export async function cloudFrontTraffic(
  options: AwsAccountOptions,
  projectId: string,
  domain: string,
  from: number,
  to: number,
) {
  const signal = AbortSignal.timeout(20_000);
  const { config } = awsAccountAccess(options, signal);
  const stacks = new CloudFormationClient(config);
  // CloudFront publishes global distribution metrics to Northern Virginia.
  const monitor = new CloudWatchClient({ ...config, region: "us-east-1" });
  const opts = { abortSignal: signal };
  try {
    const stack = await publishedSiteStack(stacks, awsReleaseName(options, projectId), projectId, domain, signal);
    const distributionId = await siteDistributionId(stacks, stack, signal);
    const ageDays = (Date.now() - from) / 86_400_000;
    const period = ageDays >= 63 ? 3600 : ageDays >= 15 ? 300 : 60;
    const queries = Object.entries(metrics).map(([Id, MetricName]) => ({
      Id,
      MetricStat: {
        Stat: "Sum",
        Period: period,
        Metric: {
          Namespace: "AWS/CloudFront",
          MetricName,
          Dimensions: [
            { Name: "DistributionId", Value: distributionId },
            { Name: "Region", Value: "Global" },
          ],
        },
      },
    }));
    const buckets = new Map<number, TrafficHour>();
    let token: string | undefined;
    do {
      const result = await monitor.send(
        new GetMetricDataCommand({
          StartTime: new Date(from),
          EndTime: new Date(to),
          MetricDataQueries: queries,
          NextToken: token,
        }),
        opts,
      );
      for (const series of result.MetricDataResults ?? []) {
        if (
          series.StatusCode !== "Complete" &&
          !(series.StatusCode === "PartialData" && result.NextToken)
        ) {
          throw new Error(
            `CloudWatch returned ${series.StatusCode ?? "incomplete data"} for ${series.Id}.`,
          );
        }
        const key = series.Id;
        if (key !== "requests" && key !== "upload" && key !== "download") continue;
        for (const [i, time] of (series.Timestamps ?? []).entries()) {
          const value = series.Values?.[i];
          if (value === undefined || +time < from || +time >= to) continue;
          const timestamp = Math.floor(+time / 3_600_000) * 3600;
          const bucket = buckets.get(timestamp) ?? {
            timestamp,
            requests: 0,
            upload: 0,
            download: 0,
          };
          bucket[key] += value;
          buckets.set(timestamp, bucket);
        }
      }
      token = result.NextToken;
    } while (token);
    return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp);
  } finally {
    monitor.destroy();
    stacks.destroy();
  }
}
