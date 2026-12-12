import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { ECSClient } from "@aws-sdk/client-ecs";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { awsComposeObservability } from "./observability";
import { id, serviceKey } from "./infra-shared";

const release = { resource: "arn:aws:ecs:us-east-1:123456789012:cluster/demo", revision: "rev-1" };
const createMonitor = () =>
  awsComposeObservability({
    roleArn: "arn:aws:iam::123456789012:role/project",
    region: "us-east-1",
    externalId: "external",
  });
function owned(owner = "project", extra: Record<string, string> = {}) {
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
    const outputs = cmd.input.StackName.endsWith("-data")
      ? { ClusterArn: release.resource, LogGroup: "project-logs" }
      : {
          Revision: release.revision,
          ["Node" + id("web")]: JSON.stringify({
            name: "web",
            target: "fargate",
            cpu: 512,
            memory: 1024,
            replicas: 3,
          }),
          ["Node" + id("db")]: JSON.stringify({ name: "db", target: "postgres" }),
          [serviceKey("web")]: "arn:aws:ecs:us-east-1:123456789012:service/demo/web-service",
          ...extra,
        };
    return {
      Stacks: [
        {
          StackId: "stack",
          Tags: [{ Key: "openship:project", Value: owner }],
          Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({
            OutputKey,
            OutputValue,
          })),
        },
      ],
    };
  });
}
afterEach(() => vi.restoreAllMocks());

it("uses ECS service dimensions and scales reservation percentages to cores and MiB across pages", async () => {
  const monitor = createMonitor();
  owned();
  const start = Date.parse("2026-01-01T10:00:00Z");
  const requests = vi
    .spyOn(CloudWatchClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      const query = cmd.input.MetricDataQueries;
      expect(query).toHaveLength(2);
      expect(query[0].MetricStat).toMatchObject({
        Period: 300,
        Stat: "Average",
        Metric: {
          Namespace: "AWS/ECS",
          MetricName: "CPUUtilization",
          Dimensions: [
            { Name: "ClusterName", Value: "demo" },
            { Name: "ServiceName", Value: "web-service" },
          ],
        },
      });
      const first = !cmd.input.NextToken;
      return {
        NextToken: first ? "next" : undefined,
        MetricDataResults: [
          {
            Id: first ? "cpu0" : "mem0",
            StatusCode: first ? "PartialData" : "Complete",
            Timestamps: [new Date(start)],
            Values: [first ? 50 : 25],
          },
        ],
      };
    });
  const metrics = await monitor.metrics("project", start, start + 300_000, 300, release);
  expect(requests).toHaveBeenCalledTimes(2);
  expect(metrics).toEqual([
    {
      name: "web",
      cpuCores: 1.5,
      memoryMb: 3072,
      points: [{ timestamp: start, cpuPercent: 75, memoryMb: 768 }],
    },
  ]);
});

it("reads newest-first stream pages for the deployed revision and returns a chronological tail", async () => {
  const monitor = createMonitor();
  owned();
  const request = vi
    .spyOn(CloudWatchLogsClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      const first = !cmd.input.nextToken;
      return {
        events: first
          ? []
          : [
              {
                eventId: "2",
                logStreamName: "rev-1/web/app/task",
                timestamp: 200,
                message: "error loading",
              },
              {
                eventId: "1",
                logStreamName: "rev-1/web/app/task",
                timestamp: 100,
                message: "starting",
              },
            ],
        nextToken: first ? "next" : undefined,
      };
    });
  const lines = await monitor.logs("project", { release, tail: 2, service: "web" });
  expect(request).toHaveBeenCalledTimes(2);
  expect((request.mock.calls[0][0] as any).input).toMatchObject({
    logGroupName: "project-logs",
    logStreamNamePrefix: "rev-1/web/",
    startFromHead: false,
    limit: 2,
  });
  expect(lines.map((l) => l.entry.message)).toEqual(["starting", "error loading"]);
  expect(lines[1].entry.level).toBe("error");
  expect((await monitor.logs("project", { release, tail: 1 }))[0].entry.message).toBe(
    "[web] error loading",
  );
});

it("merges only active task revisions after a selective deployment", async () => {
  const monitor = createMonitor();
  owned("project", {
    ["Node" + id("worker")]: JSON.stringify({ name: "worker", target: "fargate" }),
    ["Revision" + id("worker")]: "old",
  });
  vi.spyOn(CloudWatchLogsClient.prototype, "send").mockImplementation(async (cmd: any) => ({
    events:
      cmd.input.logStreamNamePrefix === "old/"
        ? [
            {
              eventId: "3",
              logStreamName: "old/web/app/task",
              timestamp: 300,
              message: "superseded",
            },
            {
              eventId: "1",
              logStreamName: "old/worker/app/task",
              timestamp: 100,
              message: "unchanged",
            },
          ]
        : [
            {
              eventId: "2",
              logStreamName: "rev-1/web/app/task",
              timestamp: 200,
              message: "deployed",
            },
          ],
  }));
  const lines = await monitor.logs("project", { release, tail: 3 });
  expect(lines.map((l) => l.entry.message)).toEqual(["[worker] unchanged", "[web] deployed"]);
});

it("rejects stale revisions, foreign resources and managed data services before reading any logs", async () => {
  const monitor = createMonitor();
  owned();
  const logs = vi
    .spyOn(CloudWatchLogsClient.prototype, "send")
    .mockRejectedValue(new Error("unexpected call"));
  await expect(
    monitor.logs("project", { release: { ...release, revision: "old" }, tail: 3 }),
  ).rejects.toThrow("active deployment");
  await expect(
    monitor.logs("project", { release: { ...release, resource: "another" }, tail: 3 }),
  ).rejects.toThrow("active deployment");
  await expect(monitor.logs("project", { release, service: "db", tail: 3 })).rejects.toThrow(
    "ECS task logs",
  );
  await expect(monitor.logs("foreign", { release, tail: 3 })).rejects.toThrow("ownership");
  expect(logs).not.toHaveBeenCalled();
});

it("does not show a stale CloudWatch reading for a stopped service", async () => {
  const monitor = createMonitor();
  owned();
  vi.spyOn(ECSClient.prototype, "send").mockImplementation(async () => ({
    services: [
      {
        clusterArn: release.resource,
        serviceArn: "arn:aws:ecs:us-east-1:123456789012:service/demo/web-service",
        status: "ACTIVE",
        runningCount: 0,
        desiredCount: 0,
      },
    ],
  }));
  const cloudWatch = vi
    .spyOn(CloudWatchClient.prototype, "send")
    .mockRejectedValue(new Error("unexpected read"));
  const samples = await monitor.metrics(
    "project",
    Date.now() - 300000,
    Date.now(),
    60,
    release,
    true,
  );
  expect(samples).toMatchObject([{ status: "stopped", points: [] }]);
  expect(cloudWatch).not.toHaveBeenCalled();
});
