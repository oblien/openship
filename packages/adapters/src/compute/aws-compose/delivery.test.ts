import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { ECSClient } from "@aws-sdk/client-ecs";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import type { AwsComposeService } from "@repo/core";
import { awsComposeDelivery, drainComposeTasks } from "./delivery";
import { awsReleaseName } from "../aws-release/remove";
import { endpointKey, scheduleKey, serviceKey, servicesTemplate, taskKey } from "./infra";
import { id } from "./infra-shared";

const options = {
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/openship",
  externalId: "external",
};
const release = { project: "project", kind: "compose" as const, url: "https://app.cloudfront.net" };
afterEach(() => vi.restoreAllMocks());

function fixture(isPublic = true) {
  const state = {
    owner: "project",
    desiredCount: 3,
    enabled: true,
    schedule: "ENABLED",
    stackStatus: "CREATE_COMPLETE",
    taskDefinition: "web-task",
    cluster: "cluster",
    fail: false,
  };
  const changes: string[] = [];
  const foundation = {
    ...(isPublic && { AlbDnsName: "private.elb.amazonaws.com", AlbArn: "alb-arn" }),
    LogGroup: "log",
    VpcId: "vpc",
    TaskSecurityGroup: "sg",
    AlbSecurityGroup: "sg-alb",
    SubnetA: "a",
    SubnetB: "b",
    NamespaceId: "discovery",
    ListenerArn: "listener",
    ClusterArn: "cluster",
    [endpointKey("db")]: "db.internal",
    FileSystem: "fs-123",
  };
  function service(name: string, settings: Partial<AwsComposeService>): AwsComposeService {
    return {
      name,
      cpu: 256,
      memory: 512,
      ports: [],
      storageGiB: 20,
      replicas: 1,
      secretKeys: [],
      volumes: [],
      dependsOn: [],
      target: "fargate",
      image: "alpine:3",
      rebuild: true,
      ...settings,
    };
  }
  const plan = {
    services: [
      service("web", { dependsOn: ["db"], replicas: 3, ...(isPublic && { path: "/", port: 80 }) }),
      service("db", { target: "postgres" }),
      service("nightly", { target: "schedule", schedule: "rate(1 day)" }),
    ],
  };
  const template = servicesTemplate("demo", plan, foundation, {}, {}, "revision");
  const outputs = {
    ...Object.fromEntries(
      Object.entries(template.Outputs).map(([key, output]) => [key, output.Value]),
    ),
    [serviceKey("web")]: "service-arn",
    [taskKey("web")]: "web-task",
    [scheduleKey("nightly")]: "schedule",
    [taskKey("nightly")]: "nightly-task",
    ["Scheduler" + id("nightly")]: "scheduler-role",
  };
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
    const name = cmd.input.StackName;
    const stack = name.endsWith("-site")
      ? { Domain: "app.cloudfront.net", DistributionId: "E1" }
      : name.endsWith("-data")
        ? foundation
        : outputs;
    return {
      Stacks: [
        {
          StackId: name,
          StackStatus: state.stackStatus,
          Tags: [{ Key: "openship:project", Value: state.owner }],
          Outputs: Object.entries(stack).map(([OutputKey, OutputValue]) => ({
            OutputKey,
            OutputValue,
          })),
        },
      ],
    };
  });
  const edge = vi.spyOn(CloudFrontClient.prototype, "send").mockImplementation(async (cmd: any) => {
    const config = {
      Enabled: state.enabled,
      Origins: {
        Items: [
          {
            Id: "compose",
            DomainName: foundation.AlbDnsName,
            VpcOriginConfig: { VpcOriginId: "vo" },
          },
        ],
      },
      Aliases: { Items: ["www.example.com"] },
    };
    if (cmd.constructor.name === "GetDistributionCommand")
      return {
        ETag: "etag",
        Distribution: {
          DomainName: "app.cloudfront.net",
          Status: "Deployed",
          DistributionConfig: config,
        },
      };
    expect(cmd.input).toEqual({
      Id: "E1",
      IfMatch: "etag",
      DistributionConfig: { ...config, Enabled: !state.enabled },
    });
    state.enabled = cmd.input.DistributionConfig.Enabled;
    changes.push("edge:" + state.enabled);
    return {};
  });
  const ecs = vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "DescribeServicesCommand") {
      expect(cmd.input).toEqual({ cluster: "cluster", services: ["service-arn"] });
      return {
        services: [
          {
            serviceArn: "service-arn",
            clusterArn: "cluster",
            status: "ACTIVE",
            taskDefinition: state.taskDefinition,
            desiredCount: state.desiredCount,
            runningCount: state.desiredCount,
          },
        ],
      };
    }
    if (state.fail) throw new Error("ECS temporarily unavailable");
    expect(cmd.input).toEqual({
      cluster: "cluster",
      service: "service-arn",
      desiredCount: state.desiredCount ? 0 : 3,
    });
    state.desiredCount = cmd.input.desiredCount;
    changes.push("ecs:" + state.desiredCount);
    return {};
  });
  vi.spyOn(SchedulerClient.prototype, "send").mockImplementation(async (cmd: any) => {
    const schedule = {
      Name: "schedule",
      GroupName: "default",
      State: state.schedule,
      ScheduleExpression: "rate(1 day)",
      ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" },
      Target: {
        Arn: state.cluster,
        RoleArn: "scheduler-role",
        EcsParameters: { TaskDefinitionArn: "nightly-task" },
        RetryPolicy: { MaximumRetryAttempts: 2 },
      },
    };
    if (cmd.constructor.name === "GetScheduleCommand") return schedule;
    expect(cmd.input).toEqual({
      ...schedule,
      State: state.schedule === "ENABLED" ? "DISABLED" : "ENABLED",
    });
    state.schedule = cmd.input.State;
    changes.push("cron:" + state.schedule);
    return {};
  });
  return { adapter: awsComposeDelivery(options), changes, state, edge, ecs };
}

it("inspects the live private origin, paths, tasks and data relationships", async () => {
  const { adapter, changes } = fixture();
  const result = await adapter.inspect(release);
  expect(result.aliases).toEqual(["www.example.com"]);
  expect(result.topology.nodes.map((n) => n.service)).toEqual([
    "cloudfront",
    "alb",
    "efs",
    "ecs",
    "rds",
    "eventbridge",
    "ecs",
  ]);
  expect(result.topology.routes).toEqual(
    expect.arrayContaining([
      { source: "alb", target: "service:web", label: "/" },
      { source: "service:web", target: "service:db", label: "Depends on" },
      { source: "trigger:nightly", target: "service:nightly", label: "Run task" },
    ]),
  );
  expect(changes).toEqual([]);
});

it("retries a partial pause without duplicate changes, then restores the deployed replica count", async () => {
  const { adapter, state, changes } = fixture();
  state.fail = true;
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("ECS temporarily unavailable");
  state.fail = false;
  await adapter.setEnabled(release, false);
  await adapter.setEnabled(release, false);
  const paused = await adapter.inspect(release);
  expect(
    paused.topology.nodes
      .filter((n) => ["ecs", "eventbridge", "cloudfront"].includes(n.service))
      .every((n) => n.state === "disabled"),
  ).toBe(true);
  await adapter.setEnabled(release, true);
  expect(changes).toEqual([
    "edge:false",
    "cron:DISABLED",
    "ecs:0",
    "ecs:3",
    "cron:ENABLED",
    "edge:true",
  ]);
});

it("scales private workers and pauses schedules without requiring a domain", async () => {
  const { adapter, changes, edge } = fixture(false);
  const worker = { ...release, url: "" };
  expect((await adapter.inspect(worker)).domain).toBe("");
  await adapter.setEnabled(worker, false);
  expect(changes).toEqual(["cron:DISABLED", "ecs:0"]);
  expect(edge).not.toHaveBeenCalled();
});

it("refuses foreign stacks, changed targets, active updates and mismatched URLs before any mutation", async () => {
  const { adapter, changes, state } = fixture();
  state.owner = "foreign";
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("ownership");
  state.owner = "project";
  state.stackStatus = "UPDATE_IN_PROGRESS";
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("updating");
  state.stackStatus = "UPDATE_ROLLBACK_FAILED";
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("recovering");
  state.stackStatus = "UPDATE_COMPLETE";
  await expect(adapter.setEnabled({ ...release, resource: "other" }, false)).rejects.toThrow(
    "do not match",
  );
  await expect(adapter.setEnabled({ ...release, revision: "stale" }, false)).rejects.toThrow(
    "do not match",
  );
  state.taskDefinition = "edited-outside-openship";
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("do not match");
  state.taskDefinition = "web-task";
  await expect(
    adapter.setEnabled({ ...release, url: "https://wrong.cloudfront.net" }, false),
  ).rejects.toThrow("does not match");
  state.cluster = "unexpected";
  await expect(adapter.setEnabled(release, false)).rejects.toThrow("do not match");
  expect(changes).toEqual([]);
});

it("drains only project-owned standalone tasks before removing the foundation", async () => {
  const name = awsReleaseName(options, "project");
  const arn = "arn:aws:ecs:us-east-1:123456789012:";
  const cluster = arn + "cluster/" + name;
  const family = name + "-" + id("nightly");
  const job = {
    taskArn: arn + "task/" + name + "/job",
    clusterArn: cluster,
    taskDefinitionArn: arn + "task-definition/" + family + ":2",
    group: "family:" + family,
    lastStatus: "RUNNING",
  };
  const service = { ...job, taskArn: job.taskArn + "service", group: "service:web" };
  const other = {
    ...job,
    taskArn: job.taskArn + "other",
    taskDefinitionArn: arn + "task-definition/foreign:1",
    group: "family:foreign",
  };
  const stopped: string[] = [];
  let checked = false;
  let incomplete = true;
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
    expect(cmd.input.StackName).toBe(name + "-data");
    return {
      Stacks: [
        {
          StackId: "data",
          StackStatus: "CREATE_COMPLETE",
          Tags: [{ Key: "openship:project", Value: "project" }],
          Outputs: [{ OutputKey: "ClusterArn", OutputValue: cluster }],
        },
      ],
    };
  });
  vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    expect(cmd.input.cluster).toBe(cluster);
    switch (cmd.constructor.name) {
      case "ListTasksCommand":
        return cmd.input.nextToken
          ? { taskArns: [job.taskArn] }
          : { taskArns: [service.taskArn, other.taskArn], nextToken: "next-page" };
      case "DescribeTasksCommand":
        if (incomplete && cmd.input.tasks.includes(job.taskArn))
          return { failures: [{ arn: job.taskArn, reason: "ACCESS_DENIED" }] };
        if (stopped.length) {
          checked = true;
          return { tasks: [{ ...job, lastStatus: "STOPPED" }] };
        }
        return {
          tasks: [job, service, other].filter((task) => cmd.input.tasks.includes(task.taskArn)),
        };
      case "StopTaskCommand":
        stopped.push(cmd.input.task);
        return {};
      default:
        throw new Error("Unexpected ECS operation");
    }
  });
  await expect(drainComposeTasks(options, "project", new AbortController().signal)).rejects.toThrow(
    "Could not verify",
  );
  expect(stopped).toEqual([]);
  incomplete = false;
  await drainComposeTasks(options, "project", new AbortController().signal);
  expect(stopped).toEqual([job.taskArn]);
  expect(checked).toBe(true);
});
