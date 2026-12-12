import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient, UpdateDistributionCommand } from "@aws-sdk/client-cloudfront";
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
  UpdateServiceCommand,
  type Service,
} from "@aws-sdk/client-ecs";
import {
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
  type GetScheduleOutput,
} from "@aws-sdk/client-scheduler";
import type { DeliveryTopology } from "@repo/contracts";
import {
  AppError,
  awsComposeTopology,
  mapConcurrent,
  type AwsComposeBinding,
  type AwsComposeResource,
} from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { readSiteDistribution } from "../aws-release/domains";
import { awsReleaseName } from "../aws-release/remove";
import { poll, publishedSiteStack, readOwnedStack, stackOutputs } from "../aws-release/stacks";
import { composeWorkloads, endpointKey, scheduleKey, serviceKey, taskKey } from "./infra";
import { required } from "./infra-shared";

type Release = {
  project: string;
  kind: "compose";
  url: string;
  resource?: string;
  revision?: string;
};
type Site = Awaited<ReturnType<typeof readSiteDistribution>>;
const mismatch = () =>
  new AppError(
    "The AWS resources do not match the project's active Compose deployment.",
    409,
    "HOSTING_RELEASE_MISMATCH",
  );

/** Deleting a schedule or deregistering a task definition does not stop a
 * task that has already started. Run after the scheduler and service stacks
 * have gone, before removing the cluster, EFS mount targets or subnets. */
export async function drainComposeTasks(
  options: AwsAccountOptions,
  projectId: string,
  signal: AbortSignal,
  progress?: (message: string) => Promise<void>,
) {
  const { account, config } = awsAccountAccess(options, signal);
  const cloud = new CloudFormationClient(config);
  const ecs = new ECSClient(config);
  const name = awsReleaseName(options, projectId);
  const opts = { abortSignal: signal };
  try {
    const data = await readOwnedStack(cloud, name + "-data", projectId, signal);
    if (
      !data ||
      data.StackStatus === "DELETE_IN_PROGRESS" ||
      data.StackStatus === "DELETE_COMPLETE"
    )
      return;
    const cluster = stackOutputs(data).ClusterArn;
    // A rolled-back foundation may never have created a cluster.
    if (!cluster) return;
    const arn = "arn:aws:ecs:" + options.region + ":" + account + ":";
    if (!cluster.startsWith(arn + "cluster/")) throw mismatch();
    const familyPrefix = arn + "task-definition/" + name + "-";
    const pending = new Set<string>();
    const describe = async (tasks: string[]) => {
      const batch = await ecs.send(new DescribeTasksCommand({ cluster, tasks }), opts);
      const unresolved = new Set(tasks);
      for (const task of batch.tasks ?? []) {
        if (task.clusterArn !== cluster || !task.taskArn || !unresolved.delete(task.taskArn))
          throw mismatch();
      }
      for (const failure of batch.failures ?? []) {
        if (failure.arn && failure.reason === "MISSING") unresolved.delete(failure.arn);
      }
      if (unresolved.size) throw new Error("Could not verify the state of active ECS tasks.");
      return batch.tasks ?? [];
    };
    let nextToken: string | undefined;
    do {
      const page = await ecs.send(
        new ListTasksCommand({ cluster, desiredStatus: "RUNNING", nextToken }),
        opts,
      );
      const tasks = page.taskArns ?? [];
      if (tasks.length) {
        for (const task of await describe(tasks)) {
          const definition = task.taskDefinitionArn;
          if (
            !task.taskArn ||
            !definition?.startsWith(familyPrefix) ||
            !/^[a-f0-9]{16}:[0-9]+$/.test(definition.slice(familyPrefix.length)) ||
            task.group !==
              "family:" + definition.slice((arn + "task-definition/").length).split(":")[0] ||
            task.lastStatus === "STOPPED"
          )
            continue;
          pending.add(task.taskArn);
        }
      }
      nextToken = page.nextToken;
    } while (nextToken);
    if (!pending.size) return;
    await progress?.("Stopping active ECS jobs and scheduled tasks.");
    await mapConcurrent([...pending], 4, async (task) => {
      await ecs.send(
        new StopTaskCommand({ cluster, task, reason: "OpenShip project removal" }),
        opts,
      );
    });
    await poll(async () => {
      const tasks = [...pending].slice(0, 100);
      const running = new Set(
        (await describe(tasks))
          .filter((task) => task.lastStatus !== "STOPPED")
          .map((task) => task.taskArn),
      );
      for (const arn of tasks) if (!running.has(arn)) pending.delete(arn);
      return pending.size ? undefined : true;
    }, signal);
  } catch (error) {
    if (!(error instanceof Error && error.name === "ClusterNotFoundException")) throw error;
  } finally {
    ecs.destroy();
    cloud.destroy();
  }
}

export async function describeComposeServices(
  ecs: ECSClient,
  cluster: string,
  serviceArns: string[],
  signal: AbortSignal,
) {
  const services = new Map<string, Service>();
  for (let i = 0; i < serviceArns.length; i += 10) {
    const arns = serviceArns.slice(i, i + 10);
    const result = await ecs.send(new DescribeServicesCommand({ cluster, services: arns }), {
      abortSignal: signal,
    });
    for (const service of result.services ?? []) {
      if (!service.serviceArn || service.clusterArn !== cluster || service.status !== "ACTIVE")
        throw mismatch();
      services.set(service.serviceArn, service);
    }
    if (arns.some((arn) => !services.has(arn))) throw mismatch();
  }
  return services;
}

function state(service: Service): NonNullable<AwsComposeResource["state"]> {
  if (service.deployments?.some((d) => d.rolloutState === "FAILED")) return "failed";
  if (
    service.pendingCount ||
    service.runningCount !== service.desiredCount ||
    service.deployments?.some((d) => d.rolloutState === "IN_PROGRESS")
  )
    return "pending";
  return service.desiredCount ? "configured" : "disabled";
}

function topology(
  foundation: Record<string, string>,
  deployed: Record<string, string>,
  site: Site | undefined,
  services: Map<string, Service>,
  schedules: Map<string, GetScheduleOutput>,
): DeliveryTopology {
  const resources: AwsComposeResource[] = [];
  for (const [key, raw] of Object.entries(deployed)) {
    if (!key.startsWith("Node")) continue;
    const binding: AwsComposeBinding = JSON.parse(raw);
    const { name, target } = binding;
    if (["postgres", "mysql", "valkey", "existing"].includes(target)) {
      resources.push({ ...binding, description: required(foundation, endpointKey(name)) });
      continue;
    }
    const service = services.get(deployed[serviceKey(name)]);
    const schedule = schedules.get(deployed[scheduleKey(name)]);
    if ((target === "fargate" && !service) || (target === "schedule" && !schedule))
      throw mismatch();
    if (service && service.taskDefinition !== required(deployed, taskKey(name))) throw mismatch();
    resources.push({
      ...binding,
      schedule: schedule?.ScheduleExpression,
      description: service
        ? `Fargate · ${service.runningCount}/${service.desiredCount} running`
        : schedule
          ? "Scheduled Fargate task"
          : "Fargate deployment job",
      state: service ? state(service) : schedule?.State === "DISABLED" ? "disabled" : "configured",
    });
  }
  return awsComposeTopology({
    ingress: site && {
      domain: site.domain,
      loadBalancer: foundation.AlbDnsName,
      state: site.pending ? "pending" : site.config.Enabled ? "configured" : "disabled",
    },
    fileSystem: foundation.FileSystem,
    services: resources,
  });
}

/** Manage exactly the declared services in the tagged stack. A private worker
 * deployment has no distribution, viewer hostname or public route to change. */
export function awsComposeDelivery(options: AwsAccountOptions) {
  async function access(release: Release, enabled?: boolean) {
    const signal = AbortSignal.timeout(enabled === undefined ? 25_000 : 90_000);
    const { config } = awsAccountAccess(options, signal);
    const opts = { abortSignal: signal };
    const cloud = new CloudFormationClient(config);
    const edge = new CloudFrontClient({ ...config, region: "us-east-1" });
    const ecs = new ECSClient(config);
    const scheduler = new SchedulerClient(config);
    try {
      const name = awsReleaseName(options, release.project);
      const stack = (suffix: string) =>
        readOwnedStack(cloud, name + suffix, release.project, signal);
      const data = await stack("-data");
      const live = (await stack("-services")) ?? (await stack("-jobs"));
      if (!data || !live) throw mismatch();
      const foundation = stackOutputs(data);
      const deployed = stackOutputs(live);
      const cluster = required(foundation, "ClusterArn");
      if (
        (release.resource !== undefined && release.resource !== cluster) ||
        (release.revision !== undefined && release.revision !== deployed.Revision)
      )
        throw mismatch();
      const siteStack = release.url
        ? await publishedSiteStack(
            cloud,
            name,
            release.project,
            new URL(release.url).hostname,
            signal,
          )
        : undefined;
      if (Boolean(siteStack) !== Boolean(foundation.AlbArn)) throw mismatch();
      const updating = [siteStack, data, live].some((s) =>
        s?.StackStatus?.endsWith("_IN_PROGRESS"),
      );
      if (enabled !== undefined) {
        if (updating)
          throw new AppError("The AWS Compose stack is updating. Retry after it finishes.", 409);
        if (
          [siteStack, data, live].some(
            (s) =>
              s &&
              !["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
                s.StackStatus ?? "",
              ),
          )
        )
          throw new AppError("Wait until AWS finishes recovering the Compose stack.", 409);
      }
      const site = siteStack
        ? await readSiteDistribution(cloud, edge, siteStack, signal)
        : undefined;
      if (
        site &&
        !site.config.Origins?.Items?.some(
          (origin) =>
            origin.DomainName === foundation.AlbDnsName && origin.VpcOriginConfig?.VpcOriginId,
        )
      )
        throw mismatch();
      const workloads = composeWorkloads(deployed);
      const services = await describeComposeServices(
        ecs,
        cluster,
        workloads.services.map((s) => s.arn),
        signal,
      );
      const schedules = new Map<string, GetScheduleOutput>();
      await mapConcurrent(workloads.schedules, 4, async (Name) => {
        const schedule = await scheduler.send(new GetScheduleCommand({ Name }), opts);
        const suffix = Object.keys(deployed)
          .find((k) => k.startsWith("Schedule") && deployed[k] === Name)
          ?.slice("Schedule".length);
        if (
          !suffix ||
          schedule.Name !== Name ||
          !schedule.ScheduleExpression ||
          !schedule.FlexibleTimeWindow ||
          schedule.Target?.Arn !== cluster ||
          schedule.Target.RoleArn !== required(deployed, "Scheduler" + suffix) ||
          schedule.Target.EcsParameters?.TaskDefinitionArn !== required(deployed, "Task" + suffix)
        )
          throw mismatch();
        schedules.set(Name, schedule);
      });
      // Validate the entire deployment before issuing any mutations.
      const graph = topology(foundation, deployed, site, services, schedules);
      let pending =
        updating || !!site?.pending || [...services.values()].some((s) => state(s) === "pending");
      if (enabled !== undefined) {
        const toggleViewer = async () => {
          if (!site || site.config.Enabled === enabled) return;
          await edge.send(
            new UpdateDistributionCommand({
              Id: site.id,
              IfMatch: site.revision,
              DistributionConfig: { ...site.config, Enabled: enabled },
            }),
            opts,
          );
          pending = true;
        };
        const toggleSchedules = () =>
          mapConcurrent([...schedules.values()], 4, async (schedule) => {
            const State = enabled ? "ENABLED" : "DISABLED";
            if (schedule.State === State) return;
            // UpdateSchedule replaces all fields. Preserve timing, retries, IAM and the exact task revision.
            const {
              Name,
              GroupName,
              ScheduleExpression,
              ScheduleExpressionTimezone,
              FlexibleTimeWindow,
              StartDate,
              EndDate,
              Description,
              Target,
              ActionAfterCompletion,
              KmsKeyArn,
            } = schedule;
            await scheduler.send(
              new UpdateScheduleCommand({
                Name,
                GroupName,
                ScheduleExpression,
                ScheduleExpressionTimezone,
                FlexibleTimeWindow,
                StartDate,
                EndDate,
                Description,
                Target,
                ActionAfterCompletion,
                KmsKeyArn,
                State,
              }),
              opts,
            );
          });
        if (!enabled) {
          await toggleViewer();
          await toggleSchedules();
        }
        await mapConcurrent(workloads.services, 4, async ({ arn, replicas }) => {
          const desiredCount = enabled ? replicas : 0;
          if (services.get(arn)?.desiredCount === desiredCount) return;
          await ecs.send(new UpdateServiceCommand({ cluster, service: arn, desiredCount }), opts);
          pending = true;
        });
        if (enabled) {
          await toggleSchedules();
          await toggleViewer();
        }
      }
      return {
        topology: graph,
        domain: site?.domain ?? "",
        aliases: site?.config.Aliases?.Items ?? [],
        pending,
      };
    } finally {
      scheduler.destroy();
      ecs.destroy();
      edge.destroy();
      cloud.destroy();
    }
  }
  return {
    updateRoutes: async (release: Required<Release>, change: import("./reroute").RouteUpdate) =>
      (await import("./reroute")).updateComposeRoutes(options, release, change),
    inspect: (release: Release) => access(release),
    setEnabled: async (release: Release, enabled: boolean) => ({
      pending: (await access(release, enabled)).pending,
    }),
  };
}
