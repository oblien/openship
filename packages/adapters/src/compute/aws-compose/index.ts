import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { EC2Client } from "@aws-sdk/client-ec2";
import { cloudFrontOriginPrefix } from "./infra-foundation";
import {
  ECSClient,
  RunTaskCommand,
  DescribeTasksCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { ManagedPublication, ManagedReleaseRequest } from "../managed-release";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName, removeReleaseSite } from "../aws-release/remove";
import { releaseStorage } from "../aws-release/storage";
import {
  deleteOwnedStack,
  readOwnedStack,
  poll,
  stackOutputs,
} from "../aws-release/stacks";
import { withInitialSiteDomains } from "../aws-release/initial-site";
import { releaseId } from "../aws-release/build";
import {
  assertFoundationUpdate,
  composeAvailabilityZones,
  foundationTemplate,
  servicesTemplate,
  taskKey,
} from "./infra";
import { composeStacks } from "./stacks";
import { scopeUpdate } from "./scope";
import { required } from "./infra-shared";
import { buildComposeImages } from "./build";
import { bindEnvironments, bindingTemplate } from "./bindings";

export async function runJob(
  ecs: ECSClient,
  foundation: Record<string, string>,
  taskDefinition: string,
  job: string,
  deployment: string,
  signal: AbortSignal,
  progress: (m: string) => void,
) {
  const cluster = required(foundation, "ClusterArn");
  const startedBy = releaseId(deployment);
  signal.throwIfAborted();
  // Once AWS has accepted a task, obtain its ARN before honoring Stop. The
  // interrupted poll below can then stop that exact task.
  const result = await ecs.send(
    new RunTaskCommand({
      cluster,
      taskDefinition,
      launchType: "FARGATE",
      startedBy,
      clientToken: releaseId(JSON.stringify([deployment, job])),
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: [required(foundation, "SubnetA"), required(foundation, "SubnetB")],
          securityGroups: [required(foundation, "TaskSecurityGroup")],
          assignPublicIp: "ENABLED",
        },
      },
    }),
    { abortSignal: AbortSignal.timeout(90_000) },
  );
  const task = result.tasks?.[0]?.taskArn;
  if (!task)
    throw new Error(
      "Could not run " + job + " · " + (result.failures?.[0]?.reason ?? "no task returned"),
    );
  let previous: string | undefined;
  const started = Date.now();
  let lastReport = 0;
  try {
    await poll(
      async () => {
        const info = await ecs.send(new DescribeTasksCommand({ cluster, tasks: [task] }), {
          abortSignal: signal,
        });
        const current = info.tasks?.[0];
        if (!current) return;
        if (current.lastStatus !== previous || Date.now() - lastReport >= 30_000) {
          lastReport = Date.now();
          progress(
            job +
              " · " +
              current.lastStatus +
              " · " +
              Math.round((lastReport - started) / 1000) +
              "s elapsed",
          );
        }
        previous = current.lastStatus;
        if (previous !== "STOPPED") return;
        const app = current.containers?.find((c) => c.name === "app");
        if (app?.exitCode !== 0) {
          const reason = app?.reason ?? current.stoppedReason ?? "ECS stopped the task";
          const exit = app?.exitCode === undefined ? "" : " · exit " + app.exitCode;
          throw new Error(job + " did not complete successfully" + exit + " · " + reason);
        }
        return true;
      },
      AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]),
    );
  } catch (error) {
    if (previous !== "STOPPED")
      await ecs.send(
        new StopTaskCommand({ cluster, task, reason: "OpenShip deployment interrupted" }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );
    throw error;
  }
}

export async function deployCompose(
  options: AwsAccountOptions,
  request: ManagedReleaseRequest,
): Promise<ManagedPublication> {
  const { projectId, deploymentId, progress } = request;
  if (!request.compose || !options.administratorAccess)
    throw new Error("AWS Compose needs a reviewed plan and an administrator connection.");
  const name = awsReleaseName(options, projectId);
  const revision = releaseId(deploymentId);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(110 * 60_000)]);
  const { config, account } = awsAccountAccess(options, signal);
  const stacks = new CloudFormationClient(config);
  const ec2 = new EC2Client(config);
  const ecs = new ECSClient(config);
  const secrets = new SecretsManagerClient(config);
  const s3 = releaseStorage(config);
  const infrastructure = composeStacks({ stacks, s3, account, projectId, name, options, signal, log: progress });
  const plan = { services: request.compose.services.map((s) => ({ ...s, buildArgs: undefined })) };
  const isPublic = plan.services.some((s) => s.target === "fargate" && s.path);
  const read = async (suffix: string) =>
    stackOutputs(await readOwnedStack(stacks, name + suffix, projectId, signal));
  const apply = async (suffix: string, template: object, operation: string, originDetached = false) => {
    progress(operation);
    if (suffix === "-jobs" || suffix === "-services")
      template = await scopeUpdate(
        stacks,
        name + suffix,
        projectId,
        plan,
        template as ReturnType<typeof servicesTemplate>,
        signal,
      );
    return infrastructure.apply(suffix, template, operation, {
      deleteOnFailure: suffix !== "-data",
      prepareUpdate: async (stack) => {
        if (suffix === "-data")
          assertFoundationUpdate(stackOutputs(stack), template as ReturnType<typeof foundationTemplate>, originDetached);
        return template;
      },
    });
  };
  try {
    progress("Connecting to AWS · ECS Fargate in " + options.region);
    await config.credentials();
    const images = await buildComposeImages(options, request, name, signal);
    return await request.publish(async (domains) => {
      // Only failed initial creations end in ROLLBACK_COMPLETE. An update
      // rollback can still serve production and must never be removed here.
      const recoverInitial = async (suffix: string, label: string) => {
        const existing = await readOwnedStack(stacks, name + suffix, projectId, signal);
        if (existing?.StackStatus !== "ROLLBACK_COMPLETE") return existing;
        progress("Removing the rolled back " + label + " before retrying");
        await deleteOwnedStack(stacks, existing.StackId!, projectId, signal);
        return undefined;
      };
      if (isPublic) await recoverInitial("-site", "CloudFront stack");
      return withInitialSiteDomains(
        stacks,
        name,
        projectId,
        isPublic ? domains : undefined,
        signal,
        progress,
        async (_, initial) => {
          const previous = stackOutputs(await recoverInitial("-data", "network"));
          const zones = await composeAvailabilityZones(ec2, previous, signal);
          const withdrawing = !!previous.AlbArn && !isPublic;
          if (withdrawing && plan.services.some((service) => service.selected === false))
            throw new Error("Removing the last public route requires a full Compose deployment.");
          let prefix = "";
          if (isPublic || withdrawing) {
            prefix = await cloudFrontOriginPrefix(ec2, signal);
          }
          const data = foundationTemplate(name, plan, prefix, zones, withdrawing);
          assertFoundationUpdate(previous, data);
          const foundation = await apply(
            "-data",
            data,
            "Preparing the ECS cluster, network and persistent storage",
          );
          const bindings = bindingTemplate(plan, await read("-bindings"));
          const refs = Object.keys(bindings.Resources).length
            ? await apply("-bindings", bindings, "Preparing encrypted runtime configuration")
            : {};
          const arns = await bindEnvironments(
            secrets,
            plan,
            request.composeEnv ?? {},
            foundation,
            refs,
            deploymentId,
            signal,
          );
          const jobs = plan.services.filter((s) => s.target === "job");
          const serviceStack = plan.services.some(
            (s) => s.target === "fargate" || s.target === "schedule",
          );
          const priorServices = await read("-services");
          if (!serviceStack && priorServices.Revision)
            throw new Error("Removing all running services requires explicit project removal.");
          if (jobs.some((s) => s.selected !== false) && priorServices.Revision !== revision) {
            const tasks = await apply(
              "-jobs",
              servicesTemplate(name, plan, foundation, images, arns, revision, "jobs"),
              "Preparing one-time ECS tasks",
            );
            for (const job of jobs)
              if (job.selected !== false)
                await runJob(
                  ecs,
                  foundation,
                  required(tasks, taskKey(job.name)),
                  job.name,
                  deploymentId,
                  signal,
                  progress,
                );
          }
          const resource = required(foundation, "ClusterArn");
          const rollOut = async () => {
            if (serviceStack)
              await apply(
                "-services",
                servicesTemplate(name, plan, foundation, images, arns, revision, "services",
                  priorServices.DefaultAddressDisabled === "true"),
                "Rolling out ECS services and schedules",
              );
          };
          if (!isPublic) {
            await rollOut();
            if (withdrawing) {
              // Both the listener rules and CloudFront VPC origin reference the ALB.
              // Only retire it once the private services have rolled out successfully.
              let lastProgress = 0;
              await removeReleaseSite(stacks, name, projectId, signal, async (message) => {
                if (Date.now() - lastProgress >= 30_000) {
                  progress(message);
                  lastProgress = Date.now();
                }
              }, request.releaseComposeDns);
              const privateData = foundationTemplate(name, plan, "", zones);
              assertFoundationUpdate(foundation, privateData, true);
              await apply("-data", privateData, "Removing the unused application load balancer", true);
            }
            return { resource, revision, images, url: "", private: true };
          }
          const previousSite = await readOwnedStack(stacks, name + "-site", projectId, signal);
          const publishEdge = () =>
            infrastructure.publishSite(foundation, previousSite, initial, request.onPhaseMeasured);
          // A brand new origin has no live traffic. Overlap both AWS waits and
          // keep the project lock until both operations have settled.
          let domain: string;
          if (previousSite) {
            domain = await publishEdge();
            await rollOut();
          } else {
            const [rollout, edge] = await Promise.allSettled([rollOut(), publishEdge()]);
            if (rollout.status === "rejected") throw rollout.reason;
            if (edge.status === "rejected") throw edge.reason;
            domain = edge.value;
          }
          return { resource, revision, images, url: "https://" + domain };
        },
      );
    });
  } finally {
    stacks.destroy();
    ec2.destroy();
    ecs.destroy();
    secrets.destroy();
    s3.destroy();
  }
}
