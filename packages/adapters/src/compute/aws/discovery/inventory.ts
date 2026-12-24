import { AmplifyClient, ListAppsCommand } from "@aws-sdk/client-amplify";
import { AppRunnerClient, ListServicesCommand } from "@aws-sdk/client-apprunner";
import {
  ElasticBeanstalkClient,
  DescribeEnvironmentsCommand,
} from "@aws-sdk/client-elastic-beanstalk";
import { EKSClient, ListClustersCommand } from "@aws-sdk/client-eks";
import { DynamoDBClient, ListTablesCommand } from "@aws-sdk/client-dynamodb";
import { SQSClient, ListQueuesCommand } from "@aws-sdk/client-sqs";
import { SNSClient, ListTopicsCommand, ListSubscriptionsCommand } from "@aws-sdk/client-sns";
import {
  SchedulerClient,
  GetScheduleCommand,
  ListSchedulesCommand,
} from "@aws-sdk/client-scheduler";
import {
  EventBridgeClient,
  ListRulesCommand,
  ListTargetsByRuleCommand,
} from "@aws-sdk/client-eventbridge";
import { mapConcurrent, type AwsImportKind, type ProviderResource } from "@repo/core";
import type { Config, Request } from "../import-data";
import { pages, usingClient } from "../import-utils";
import { dns, ref, functionRef, taskRef, type DiscoveryIndex, type Facts } from "./indexing";
import { networkInventory } from "./network";

export type Collect = (
  id?: string,
  name?: string,
  status?: string,
  detail?: string,
  facts?: Facts,
) => void;

export async function additionalInventory(
  kind: AwsImportKind,
  config: Config,
  request: Request,
  account: string,
  index?: DiscoveryIndex,
) {
  const rows: ProviderResource[] = [];
  const add: Collect = (id, name, status, detail, facts) => {
    if (!id || !name) throw new Error("Missing resource identity");
    const resource = { id, name, status: status ?? "Available", detail };
    rows.push(resource);
    index?.add(kind, resource, facts);
  };
  const prefix = (service: string) =>
    "arn:aws:" + service + ":" + config.region + ":" + account + ":";
  const arnTarget = (arn?: string) => ref(functionRef(arn) ?? arn, "Target");
  // A scheduled task is a separate run, never an invocation of a long-running
  // service. Only suggest the relationship for an exact cluster and revision.
  const taskTarget = (cluster?: string, revision?: string) =>
    ref(taskRef(cluster, revision), "Same task revision");
  switch (kind) {
    case "eks":
      await usingClient(new EKSClient(config), async (c) => {
        const clusters = await pages(async (nextToken) => {
          const d = await c.send(new ListClustersCommand({ nextToken }), request);
          return [d.clusters, d.nextToken];
        });
        for (const name of clusters)
          add(prefix("eks") + "cluster/" + name, name, undefined, "EKS cluster");
      });
      break;
    case "apprunner":
      await usingClient(new AppRunnerClient(config), async (c) => {
        const services = await pages(async (NextToken) => {
          const d = await c.send(new ListServicesCommand({ NextToken }), request);
          return [d.ServiceSummaryList, d.NextToken];
        });
        for (const s of services)
          add(s.ServiceArn, s.ServiceName, s.Status, s.ServiceUrl, {
            aliases: [dns(s.ServiceUrl)],
          });
      });
      break;
    case "beanstalk":
      await usingClient(new ElasticBeanstalkClient(config), async (c) => {
        const rows = await pages(async (NextToken) => {
          const d = await c.send(
            new DescribeEnvironmentsCommand({ NextToken, IncludeDeleted: false, MaxRecords: 100 }),
            request,
          );
          return [d.Environments, d.NextToken];
        });
        for (const e of rows)
          add(e.EnvironmentId, e.EnvironmentName, e.Status, e.ApplicationName, {
            aliases: [e.EnvironmentArn, dns(e.CNAME)],
            targets: [ref(dns(e.EndpointURL), "Load balancer")],
          });
      });
      break;
    case "amplify":
      await usingClient(new AmplifyClient(config), async (c) => {
        const apps = await pages(async (nextToken) => {
          const d = await c.send(new ListAppsCommand({ nextToken }), request);
          return [d.apps, d.nextToken];
        });
        for (const app of apps)
          add(app.appId, app.name, undefined, app.defaultDomain, {
            aliases: [app.appArn, dns(app.defaultDomain)],
          });
      });
      break;
    case "dynamodb":
      await usingClient(new DynamoDBClient(config), async (c) => {
        const names = await pages(async (ExclusiveStartTableName) => {
          const d = await c.send(new ListTablesCommand({ ExclusiveStartTableName }), request);
          return [d.TableNames, d.LastEvaluatedTableName];
        });
        for (const name of names)
          add(prefix("dynamodb") + "table/" + name, name, undefined, "DynamoDB table");
      });
      break;
    case "sqs":
      await usingClient(new SQSClient(config), async (c) => {
        const urls = await pages(async (NextToken) => {
          const d = await c.send(new ListQueuesCommand({ NextToken, MaxResults: 1000 }), request);
          return [d.QueueUrls, d.NextToken];
        });
        for (const url of urls) {
          const name = url.split("/").pop();
          add(prefix("sqs") + name, name, undefined, "SQS queue", { aliases: [url] });
        }
      });
      break;
    case "sns":
      await usingClient(new SNSClient(config), async (c) => {
        const topics = await pages(async (NextToken) => {
          const d = await c.send(new ListTopicsCommand({ NextToken }), request);
          return [d.Topics, d.NextToken];
        });
        for (const topic of topics)
          add(topic.TopicArn, topic.TopicArn?.split(":").pop(), undefined, "SNS topic");
        if (index && topics.length)
          await index.attempt("SNS subscriptions", async () => {
            const subscriptions = await pages(async (NextToken) => {
              const d = await c.send(new ListSubscriptionsCommand({ NextToken }), request);
              return [d.Subscriptions, d.NextToken];
            });
            for (const s of subscriptions)
              if (s.TopicArn && s.Endpoint && (s.Protocol === "sqs" || s.Protocol === "lambda"))
                index.addTarget(s.TopicArn, arnTarget(s.Endpoint));
          });
      });
      break;
    case "schedule":
      await usingClient(new SchedulerClient(config), async (c) => {
        const schedules = await pages(async (NextToken) => {
          const d = await c.send(new ListSchedulesCommand({ NextToken, MaxResults: 100 }), request);
          return [d.Schedules, d.NextToken];
        });
        const tasks = schedules.filter((s) => s.Target?.Arn?.startsWith("arn:aws:ecs:"));
        for (const s of schedules) {
          const cluster = s.Target?.Arn?.split(":cluster/")[1];
          add(s.Arn, s.Name, s.State, cluster ? "ECS task · " + cluster : s.GroupName, {
            targets: [arnTarget(s.Target?.Arn)],
          });
        }
        if (!index) return;
        if (tasks.length > 100) index.limited("Scheduled ECS tasks");
        await mapConcurrent(tasks.slice(0, 100), 2, (s) =>
          index.attempt("Scheduled ECS tasks", async () => {
            const { Target } = await c.send(
              new GetScheduleCommand({ Name: s.Name, GroupName: s.GroupName }),
              request,
            );
            if (s.Arn)
              index.addTarget(
                s.Arn,
                taskTarget(Target?.Arn, Target?.EcsParameters?.TaskDefinitionArn),
              );
          }),
        );
      });
      break;
    case "rule":
      await usingClient(new EventBridgeClient(config), async (c) => {
        const rules = await pages(async (NextToken) => {
          const d = await c.send(new ListRulesCommand({ NextToken }), request);
          return [d.Rules, d.NextToken];
        });
        for (const rule of rules)
          add(rule.Arn, rule.Name, rule.State, rule.ScheduleExpression ?? "Default event bus");
        if (!index) return;
        if (rules.length > 100) index.limited("EventBridge targets");
        await mapConcurrent(rules.slice(0, 100), 2, (rule) =>
          index.attempt("EventBridge targets", async () => {
            const targets = await pages(async (NextToken) => {
              const d = await c.send(
                new ListTargetsByRuleCommand({ Rule: rule.Name, NextToken }),
                request,
              );
              return [d.Targets, d.NextToken];
            });
            for (const t of targets)
              if (rule.Arn)
                index.addTarget(
                  rule.Arn,
                  t.EcsParameters
                    ? taskTarget(t.Arn, t.EcsParameters.TaskDefinitionArn)
                    : arnTarget(t.Arn),
                );
          }),
        );
      });
      break;
    default:
      await networkInventory(kind, config, request, add, index);
  }
  return rows;
}
