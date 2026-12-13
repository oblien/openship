import {
  CloudFormationClient,
  ListStacksCommand,
  ListStackResourcesCommand,
} from "@aws-sdk/client-cloudformation";
import {
  ResourceGroupsTaggingAPIClient,
  GetResourcesCommand,
} from "@aws-sdk/client-resource-groups-tagging-api";
import { mapConcurrent, type AwsImportKind } from "@repo/core";
import type { Config, Request } from "../import-data";
import { pages, usingClient } from "../import-utils";
import type { DiscoveryIndex } from "./indexing";

// Physical IDs are not globally unique. Only compare them within the matching
// resource type. Resource ARNs are safe to compare directly.
const types: Record<string, AwsImportKind> = {
  "AWS::EC2::Instance": "ec2",
  "AWS::ECS::Service": "ecs",
  "AWS::Lambda::Function": "lambda",
  "AWS::ElasticLoadBalancingV2::LoadBalancer": "alb",
  "AWS::S3::Bucket": "s3",
  "AWS::RDS::DBInstance": "rds",
  "AWS::RDS::DBCluster": "rds",
  "AWS::EFS::FileSystem": "efs",
  "AWS::ElastiCache::ReplicationGroup": "elasticache",
  "AWS::ElastiCache::ServerlessCache": "elasticache",
  "AWS::ApiGateway::RestApi": "apigateway",
  "AWS::ApiGatewayV2::Api": "apigatewayv2",
  "AWS::DynamoDB::Table": "dynamodb",
  "AWS::SQS::Queue": "sqs",
  "AWS::SNS::Topic": "sns",
  "AWS::Events::Rule": "rule",
  "AWS::Scheduler::Schedule": "schedule",
  "AWS::CertificateManager::Certificate": "acm",
  "AWS::EKS::Cluster": "eks",
  "AWS::AppRunner::Service": "apprunner",
  "AWS::ElasticBeanstalk::Environment": "beanstalk",
  "AWS::Amplify::App": "amplify",
};
export async function stackGroups(index: DiscoveryIndex, config: Config, request: Request) {
  await usingClient(new CloudFormationClient(config), async (c) => {
    const stacks = await pages(async (NextToken) => {
      const d = await c.send(new ListStacksCommand({ NextToken }), request);
      return [
        d.StackSummaries?.filter(
          (s) => s.StackId && s.StackName && !s.StackStatus?.startsWith("DELETE_"),
        ),
        d.NextToken,
      ];
    });
    if (stacks.length > 60) index.limited("CloudFormation stacks");
    const names = new Map(stacks.map((s) => [s.StackId, s.StackName!]));
    await mapConcurrent(stacks.slice(0, 60), 2, (s) =>
      index.attempt("CloudFormation resources", async () => {
        const resources = await pages(async (NextToken) => {
          const d = await c.send(
            new ListStackResourcesCommand({ StackName: s.StackId, NextToken }),
            request,
          );
          return [d.StackResourceSummaries, d.NextToken];
        });
        const root = s.RootId ?? s.StackId!;
        const group = {
          by: "stack" as const,
          id: index.token(root),
          name: names.get(root) ?? s.StackName!,
        };
        for (const item of resources) {
          const kind = types[item.ResourceType ?? ""];
          if (!kind || !item.PhysicalResourceId || item.ResourceStatus?.startsWith("DELETE_"))
            continue;
          index.groups.set(kind + ":" + item.PhysicalResourceId, group);
        }
      }),
    );
  });
}

export async function tagGroups(index: DiscoveryIndex, config: Config, request: Request) {
  await usingClient(new ResourceGroupsTaggingAPIClient(config), async (c) => {
    // Only consume application identifiers. Ignore empty, multiline and unstructured
    // values and keep staging and production suggestions separate.
    const keys = ["Application", "Project", "App", "application", "project", "app"];
    const resources = await pages(async (PaginationToken) => {
      const d = await c.send(
        new GetResourcesCommand({ PaginationToken, ResourcesPerPage: 100 }),
        request,
      );
      return [d.ResourceTagMappingList, d.PaginationToken];
    });
    for (const row of resources) {
      if (!row.ResourceARN) continue;
      const tags = new Map(row.Tags?.map((t) => [t.Key, t.Value?.trim()]));
      const first = (fields: string[]) => fields.map((k) => tags.get(k)).find(Boolean);
      const name = first(keys);
      const env = first(["Environment", "Stage", "environment", "stage"]);
      const safe = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,63}$/u;
      if (!name || !safe.test(name) || (env && !safe.test(env))) continue;
      index.groups.set(row.ResourceARN, {
        id: index.token(JSON.stringify(["tag", index.region, name, env])),
        by: "tag",
        name: env ? name + " · " + env : name,
      });
    }
  });
}
