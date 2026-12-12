import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { ECSClient } from "@aws-sdk/client-ecs";
import { describeComposeServices } from "./delivery";
import { AppError, mapConcurrent, type LogEntry, type ServiceContainerState } from "@repo/core";
import { parseLogLevel } from "../../runtime/build-pipeline";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName } from "../aws-release/remove";
import { readOwnedStack, stackOutputs } from "../aws-release/stacks";
import { id, required, serviceKey } from "./infra-shared";

type Release = { resource: string; revision: string };
type Point = { timestamp: number; cpuPercent?: number; memoryMb?: number };
type Metric = {
  name: string;
  cpuCores: number;
  memoryMb: number;
  points: Point[];
  status?: ServiceContainerState;
};

export function awsComposeObservability(options: AwsAccountOptions) {
  const { config } = awsAccountAccess(options);

  async function readDeployment(project: string, release: Release, signal: AbortSignal) {
    const stacks = new CloudFormationClient(config);
    const name = awsReleaseName(options, project);
    const stack = (suffix: string) => readOwnedStack(stacks, name + suffix, project, signal);
    try {
      const data = await stack("-data");
      const live = (await stack("-services")) ?? (await stack("-jobs"));
      const foundation = stackOutputs(data);
      const outputs = stackOutputs(live);
      if (
        !release.resource ||
        !release.revision ||
        release.resource !== foundation.ClusterArn ||
        release.revision !== outputs.Revision
      )
        throw new AppError(
          "AWS monitoring does not match the active deployment.",
          409,
          "HOSTING_RELEASE_MISMATCH",
        );
      return { foundation, outputs };
    } finally {
      stacks.destroy();
    }
  }

  // A subscription reuses its verified binding across log polls. Each
  // account adapter is scoped to one authorized caller.
  let recent:
    { key: string; expires: number; value: Awaited<ReturnType<typeof readDeployment>> } | undefined;
  async function deployed(project: string, release: Release, signal: AbortSignal) {
    const key = JSON.stringify([project, release.resource, release.revision]);
    if (recent?.key === key && recent.expires > Date.now()) return recent.value;
    const value = await readDeployment(project, release, signal);
    recent = { key, expires: Date.now() + 30_000, value };
    return value;
  }

  async function logs(
    project: string,
    input: {
      tail: number;
      service?: string;
      since?: number;
      release: Release;
      signal?: AbortSignal;
    },
  ) {
    const deadline = AbortSignal.timeout(20_000);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const { foundation, outputs } = await deployed(project, input.release, signal);
    const { service, release } = input;
    // A selective deploy may run several revisions concurrently. Query a
    // prefix per revision and exclude streams belonging to superseded tasks.
    const revisions = new Map<string, Set<string>>();
    for (const [key, value] of Object.entries(outputs)) {
      if (!key.startsWith("Node")) continue;
      const { name, target } = JSON.parse(value);
      if ((service && service !== name) || !["fargate", "job", "schedule"].includes(target))
        continue;
      const version = outputs["Revision" + id(name)] ?? release.revision;
      const names = revisions.get(version) ?? new Set<string>();
      names.add(name);
      revisions.set(version, names);
    }
    if (!revisions.size)
      throw new AppError(
        "This service does not have ECS task logs.",
        409,
        "SERVICE_LOGS_UNAVAILABLE",
      );
    const client = new CloudWatchLogsClient(config);
    const tail = Math.max(0, Math.min(input.tail, 100_000));
    const startTime = input.since ?? Date.now() - 30 * 86_400_000;
    try {
      if (!tail) return [];
      const pages = await mapConcurrent([...revisions], 4, async ([revision, names]) => {
        const lines: { id: string; entry: LogEntry }[] = [];
        let nextToken: string | undefined;
        const prefix = revision + "/" + (service ? service + "/" : "");
        do {
          const page = await client.send(
            new FilterLogEventsCommand({
              logGroupName: required(foundation, "LogGroup"),
              logStreamNamePrefix: prefix,
              startTime,
              startFromHead: false,
              limit: Math.min(tail - lines.length, 10_000),
              nextToken,
            }),
            { abortSignal: signal },
          );
          for (const event of page.events ?? []) {
            if (
              !event.eventId ||
              event.timestamp === undefined ||
              !event.logStreamName?.startsWith(prefix)
            )
              continue;
            const serviceName = event.logStreamName.split("/")[1];
            if (!names.has(serviceName)) continue;
            const message = event.message ?? "";
            lines.push({
              id: event.eventId,
              entry: {
                serviceName,
                timestamp: new Date(event.timestamp).toISOString(),
                message: service ? message : "[" + serviceName + "] " + message,
                level: parseLogLevel(message),
              },
            });
            if (lines.length === tail) break;
          }
          nextToken = page.nextToken;
        } while (nextToken && lines.length < tail);
        return lines.reverse();
      });
      return pages
        .flat()
        .sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp))
        .slice(-tail);
    } finally {
      client.destroy();
    }
  }

  async function metrics(
    project: string,
    from: number,
    to: number,
    periodSeconds: number,
    release: Release,
    live = false,
  ) {
    const signal = AbortSignal.timeout(20_000);
    const { foundation, outputs } = await deployed(project, release, signal);
    const clusterArn = required(foundation, "ClusterArn");
    const cluster = clusterArn.split("/").pop()!;
    const containers = Object.entries(outputs)
      .filter(([key]) => key.startsWith("Node"))
      .map(([, value]) => JSON.parse(value))
      .filter((node) => node.target === "fargate");
    const arns = containers.map((node) => required(outputs, serviceKey(node.name)));
    // CloudWatch samples can remain visible after a pause. Check live task
    // counts only once per sample, in batches of ten, never for history.
    let current: Awaited<ReturnType<typeof describeComposeServices>> | undefined;
    if (live && arns.length) {
      const ecs = new ECSClient(config);
      try {
        current = await describeComposeServices(ecs, clusterArn, arns, signal);
      } finally {
        ecs.destroy();
      }
    }
    const result: Metric[] = [];
    const queries = containers.flatMap((node, index) => {
      const arn = arns[index];
      const service = current?.get(arn);
      const count = service?.runningCount ?? node.replicas;
      const cpuCores = (node.cpu / 1024) * count;
      const memoryMb = node.memory * count;
      if (!Number.isFinite(cpuCores) || !Number.isFinite(memoryMb))
        throw new Error("AWS did not return the deployed Fargate capacity.");
      const item: Metric = { name: node.name, cpuCores, memoryMb, points: [] };
      if (service) item.status = count ? "running" : service.desiredCount ? "starting" : "stopped";
      result.push(item);
      if (!count) return [];
      return ["CPUUtilization", "MemoryUtilization"].map((MetricName, n) => ({
        Id: (n === 0 ? "cpu" : "mem") + index,
        MetricStat: {
          Stat: "Average",
          Period: periodSeconds,
          Metric: {
            Namespace: "AWS/ECS",
            MetricName,
            Dimensions: [
              { Name: "ClusterName", Value: cluster },
              { Name: "ServiceName", Value: arn.split("/").pop()! },
            ],
          },
        },
      }));
    });
    if (!queries.length) return result;
    const monitor = new CloudWatchClient(config);
    const samples = result.map(() => new Map<number, Point>());
    try {
      let nextToken: string | undefined;
      do {
        const page = await monitor.send(
          new GetMetricDataCommand({
            StartTime: new Date(from),
            EndTime: new Date(to),
            MetricDataQueries: queries,
            NextToken: nextToken,
          }),
          { abortSignal: signal },
        );
        for (const series of page.MetricDataResults ?? []) {
          if (
            series.StatusCode !== "Complete" &&
            !(series.StatusCode === "PartialData" && page.NextToken)
          )
            throw new Error("CloudWatch returned incomplete ECS metrics.");
          const index = Number(series.Id?.slice(3));
          const service = result[index];
          if (!service) continue;
          for (const [i, time] of (series.Timestamps ?? []).entries()) {
            const value = series.Values?.[i];
            const timestamp = +time;
            if (value === undefined || timestamp < from || timestamp >= to) continue;
            const sample = samples[index].get(timestamp) ?? { timestamp };
            // AWS reports percentages of task reservations. The existing
            // usage surface measures percent of one core and MiB per service.
            if (series.Id?.startsWith("cpu")) sample.cpuPercent = value * service.cpuCores;
            else sample.memoryMb = (value * service.memoryMb) / 100;
            samples[index].set(timestamp, sample);
          }
        }
        nextToken = page.NextToken;
      } while (nextToken);
      result.forEach((service, i) => {
        service.points = [...samples[i].values()].sort((a, b) => a.timestamp - b.timestamp);
      });
      return result;
    } finally {
      monitor.destroy();
    }
  }
  return { logs, metrics };
}
