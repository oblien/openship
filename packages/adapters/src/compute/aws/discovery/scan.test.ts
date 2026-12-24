import { afterEach, expect, it, vi } from "vitest";
import { AmplifyClient } from "@aws-sdk/client-amplify";
import { AppRunnerClient } from "@aws-sdk/client-apprunner";
import { ElasticBeanstalkClient } from "@aws-sdk/client-elastic-beanstalk";
import { EKSClient } from "@aws-sdk/client-eks";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { SNSClient } from "@aws-sdk/client-sns";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { ACMClient } from "@aws-sdk/client-acm";
import { APIGatewayClient } from "@aws-sdk/client-api-gateway";
import { ApiGatewayV2Client } from "@aws-sdk/client-apigatewayv2";
import { Route53Client } from "@aws-sdk/client-route-53";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { ResourceGroupsTaggingAPIClient } from "@aws-sdk/client-resource-groups-tagging-api";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { ElasticLoadBalancingV2Client } from "@aws-sdk/client-elastic-load-balancing-v2";
import { ECSClient } from "@aws-sdk/client-ecs";
import { EFSClient } from "@aws-sdk/client-efs";
import { ElastiCacheClient } from "@aws-sdk/client-elasticache";
import { RDSClient } from "@aws-sdk/client-rds";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { S3Client } from "@aws-sdk/client-s3";
import { EC2Client } from "@aws-sdk/client-ec2";
import { awsImportKinds, discoveryKey, suggestApplications } from "@repo/core";
import { awsImports } from "../import";
import { functionRef } from "./indexing";

const account = "123456789012";
const region = "us-east-1";
const config = { roleArn: "arn:aws:iam::" + account + ":role/test", externalId: "test", region };
const arn = (service: string, name: string) =>
  "arn:aws:" + service + ":" + region + ":" + account + ":" + name;
const fn = arn("lambda", "function:checkout");
const cluster = arn("ecs", "cluster/shared");
const task = arn("ecs", "task-definition/shop:1");
const service = arn("ecs", "service/shared/web");
const queue = arn("sqs", "orders");
const lb = arn("elasticloadbalancing", "loadbalancer/app/shop/1");
const cert = arn("acm", "certificate/aa");
const secret = "must-never-be-returned";
const denied = Object.assign(new Error(secret), { name: "AccessDeniedException" });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockAccount() {
  const commands: string[] = [];
  const calls: Record<string, unknown> = {
    DescribeRegionsCommand: {
      Regions: [
        { RegionName: "eu-west-1" },
        { RegionName: "unknown" },
        { RegionName: region },
        { RegionName: region },
      ],
    },
    ListDistributionsCommand: {
      DistributionList: {
        Items: [
          {
            Id: "DIST",
            DomainName: "cloud.example",
            Enabled: true,
            ViewerCertificate: { ACMCertificateArn: cert },
            Origins: {
              Items: [
                { DomainName: "internal.example", VpcOriginConfig: { VpcOriginId: "vpc" } },
                { DomainName: "assets.s3.us-east-1.amazonaws.com" },
              ],
            },
          },
        ],
      },
    },
    ListVpcOriginsCommand: { VpcOriginList: { Items: [{ Id: "vpc", OriginEndpointArn: lb }] } },
    ListHostedZonesCommand: { HostedZones: [{ Id: "/hostedzone/Z1", Name: "shop.example." }] },
    ListResourceRecordSetsCommand: {
      ResourceRecordSets: [
        { Type: "TXT", ResourceRecords: [{ Value: secret }] },
        { Type: "A", AliasTarget: { DNSName: "cloud.example." } },
      ],
    },
    ListCertificatesCommand: {
      CertificateSummaryList: [{ CertificateArn: cert, DomainName: "shop.example" }],
    },
    DescribeLoadBalancersCommand: {
      LoadBalancers: [
        {
          LoadBalancerArn: lb,
          Type: "application",
          LoadBalancerName: "shop",
          DNSName: "elb.example",
        },
      ],
    },
    DescribeTargetGroupsCommand: {
      TargetGroups: [{ TargetGroupArn: "tg", LoadBalancerArns: [lb] }],
    },
    DescribeListenersCommand: { Listeners: [{ Certificates: [{ CertificateArn: cert }] }] },
    ListFunctionsCommand: {
      Functions: [
        {
          FunctionArn: fn,
          FunctionName: "checkout",
          Environment: { Variables: { TOKEN: secret, ORDERS_TABLE: "cart" } },
        },
      ],
    },
    ListEventSourceMappingsCommand: {
      EventSourceMappings: [{ EventSourceArn: queue, FunctionArn: fn + ":live" }],
    },
    ListWebFunctionsCommand: {
      functions: [{ functionArn: "web-function", functionName: "portal" }],
    },
    ListBucketsCommand: { Buckets: [{ Name: "assets" }] },
    GetBucketWebsiteCommand: { IndexDocument: { Suffix: "index.html" } },
    DescribeInstancesCommand: {
      Reservations: [
        { Instances: [{ InstanceId: "i-12", InstanceType: "m5.large", PrivateIpAddress: secret }] },
      ],
    },
    ListServicesCommand: { serviceArns: [service] },
    DescribeServicesCommand: {
      services: [
        {
          serviceArn: service,
          serviceName: "web",
          clusterArn: cluster,
          taskDefinition: task,
          launchType: "FARGATE",
          runningCount: 2,
          desiredCount: 2,
          loadBalancers: [{ targetGroupArn: "tg" }],
        },
      ],
    },
    DescribeTaskDefinitionCommand: {
      taskDefinition: {
        taskDefinitionArn: task,
        cpu: "256",
        memory: "512",
        containerDefinitions: [
          {
            name: "app",
            environment: [
              {
                name: "DATABASE_URL",
                value: "postgres://root:" + secret + "@orders.internal:5432/db",
              },
              {
                name: "QUEUE",
                value: "https://sqs.us-east-1.amazonaws.com/" + account + "/orders",
              },
            ],
            mountPoints: [{ sourceVolume: "files", containerPath: "/data" }],
          },
        ],
        volumes: [{ name: "files", efsVolumeConfiguration: { fileSystemId: "fs-1" } }],
      },
    },
    DescribeDBInstancesCommand: {
      DBInstances: [
        {
          DbiResourceId: "db-1",
          DBInstanceIdentifier: "orders",
          Endpoint: { Address: "orders.internal" },
        },
      ],
    },
    DescribeDBClustersCommand: { DBClusters: [] },
    DescribeFileSystemsCommand: { FileSystems: [{ FileSystemId: "fs-1", Name: "shared" }] },
    DescribeReplicationGroupsCommand: {
      ReplicationGroups: [{ ARN: "redis", ReplicationGroupId: "cache" }],
    },
    DescribeServerlessCachesCommand: {},
    GetRestApisCommand: { items: [{ id: "api1", name: "gateway" }] },
    GetApisCommand: { Items: [{ ApiId: "v2", Name: "HTTP" }] },
    GetIntegrationsCommand: { Items: [{ IntegrationUri: fn }] },
    ListSchedulesCommand: {
      Schedules: [
        { Name: "daily", Arn: "daily", Target: { Arn: fn } },
        { Name: "task", Arn: "task-schedule", GroupName: "default", Target: { Arn: cluster } },
      ],
    },
    GetScheduleCommand: {
      Target: { Arn: cluster, EcsParameters: { TaskDefinitionArn: task }, Input: secret },
    },
    ListRulesCommand: {
      Rules: [{ Name: "nightly", Arn: "night", ScheduleExpression: "rate(1 day)" }],
    },
    ListTargetsByRuleCommand: {
      Targets: [{ Arn: cluster, EcsParameters: { TaskDefinitionArn: task }, Input: secret }],
    },
    ListTablesCommand: { TableNames: ["cart"] },
    ListQueuesCommand: {
      QueueUrls: ["https://sqs.us-east-1.amazonaws.com/" + account + "/orders"],
    },
    ListTopicsCommand: { Topics: [{ TopicArn: "topic" }] },
    ListSubscriptionsCommand: {
      Subscriptions: [
        { TopicArn: "topic", Endpoint: queue, Protocol: "sqs" },
        { TopicArn: "topic", Endpoint: secret, Protocol: "email" },
      ],
    },
    DescribeClusterCommand: {
      cluster: {
        arn: arn("eks", "cluster/kube"),
        version: "1.33",
        certificateAuthority: { data: secret },
      },
    },
    DescribeServiceCommand: {
      Service: {
        ServiceArn: "runner",
        ServiceUrl: "demo.example.org",
        InstanceConfiguration: { Cpu: "1 vCPU", Memory: "2048" },
        SourceConfiguration: {
          ImageRepository: {
            ImageConfiguration: { RuntimeEnvironmentVariables: { TOKEN: secret } },
          },
        },
      },
    },
    ListBranchesCommand: {
      branches: [{ branchName: "main", environmentVariables: { TOKEN: secret } }],
    },
    DescribeEnvironmentResourcesCommand: {
      EnvironmentResources: { LoadBalancers: [{ Name: "lb" }] },
    },
    DescribeEnvironmentsCommand: {
      Environments: [{ EnvironmentId: "env", EnvironmentName: "store", CNAME: "store.example" }],
    },
    ListAppsCommand: {
      apps: [{ appId: "front", name: "frontend", environmentVariables: { TOKEN: secret } }],
    },
    ListStacksCommand: { StackSummaries: [{ StackId: "stack1", StackName: "Shop" }] },
    ListStackResourcesCommand: {
      StackResourceSummaries: [
        { ResourceType: "AWS::ECS::Service", PhysicalResourceId: service },
        { ResourceType: "AWS::RDS::DBInstance", PhysicalResourceId: "orders" },
      ],
    },
  };
  const clients = [
    AmplifyClient,
    AppRunnerClient,
    ElasticBeanstalkClient,
    EKSClient,
    DynamoDBClient,
    SQSClient,
    SNSClient,
    SchedulerClient,
    EventBridgeClient,
    ACMClient,
    APIGatewayClient,
    ApiGatewayV2Client,
    Route53Client,
    CloudFormationClient,
    ResourceGroupsTaggingAPIClient,
    CloudFrontClient,
    ElasticLoadBalancingV2Client,
    ECSClient,
    EFSClient,
    ElastiCacheClient,
    RDSClient,
    LambdaClient,
    LambdaWebClient,
    S3Client,
    EC2Client,
  ];
  for (const Client of clients)
    vi.spyOn(Client.prototype, "send").mockImplementation(async (cmd: any) => {
      const name = cmd.constructor.name;
      commands.push(name);
      if (name === "ListClustersCommand")
        return Client === EKSClient ? { clusters: ["kube"] } : { clusterArns: [cluster] };
      if (name === "ListServicesCommand" && Client === AppRunnerClient)
        return { ServiceSummaryList: [{ ServiceArn: "runner", ServiceName: "api" }] };
      if (name === "GetResourcesCommand") {
        if (Client === APIGatewayClient)
          return {
            items: [
              {
                resourceMethods: {
                  GET: {
                    methodIntegration: {
                      uri:
                        "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/" +
                        fn +
                        ":live/invocations",
                    },
                  },
                },
              },
            ],
          };
        return cmd.input.PaginationToken
          ? {
              ResourceTagMappingList: [fn, queue].map((ResourceARN) => ({
                ResourceARN,
                Tags: [
                  { Key: "Project", Value: "Payments" },
                  { Key: "Environment", Value: "prod" },
                  { Key: "Other", Value: secret },
                ],
              })),
            }
          : { PaginationToken: "next" };
      }
      if (!(name in calls)) throw new Error("Unexpected " + name);
      if (calls[name] instanceof Error) throw calls[name];
      return calls[name];
    });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(denied));
  return { commands, calls, driver: awsImports(config) };
}

it("joins global, regional and paginated inventories and returns only the safe projection", async () => {
  const { commands, driver } = mockAccount();
  const scan = driver.discovery!;
  expect(await scan.plan()).toEqual({ scopes: ["global", region, "eu-west-1"], issues: [] });
  const global = await scan.scan("global", "key");
  const local = await scan.scan(region, "key");
  expect([...global.issues, ...local.issues]).toEqual([]);
  const nodes = [...global.resources, ...local.resources];
  expect(new Set(nodes.map((n) => n.kind))).toEqual(new Set(Object.keys(awsImportKinds)));
  expect(global.resources.map((r) => r.kind).sort()).toEqual(["cloudfront", "route53"]);
  expect(JSON.stringify(nodes)).not.toContain(secret);
  expect(JSON.stringify(nodes)).not.toContain("orders.internal");
  expect(commands.every((name) => /^(List|Describe|Get)/.test(name))).toBe(true);
  const groups = suggestApplications([global, local]);
  const shop = groups.find((g) => g.by === "stack")!;
  expect(shop.name).toBe("Shop");
  expect(shop.primary.service).toBe("web");
  expect(shop.primary.monthlyUsd).toBeCloseTo(18.02, 1);
  const pairs = shop.edges.map((e) =>
    [e.source, e.target]
      .map((id) => shop.members.find((n) => discoveryKey(n) === id)?.kind)
      .join("/"),
  );
  expect(pairs).toEqual(
    expect.arrayContaining([
      "route53/cloudfront",
      "cloudfront/alb",
      "alb/ecs",
      "ecs/rds",
      "ecs/efs",
      "cloudfront/acm",
      "ecs/sqs",
      "rule/ecs",
      "schedule/ecs",
    ]),
  );
  const payments = groups.find((g) => g.by === "tag")!;
  expect(payments.name).toBe("Payments · prod");
  expect(payments.members.map((n) => n.kind)).toEqual(
    expect.arrayContaining([
      "apigateway",
      "apigatewayv2",
      "lambda",
      "dynamodb",
      "sns",
      "sqs",
      "schedule",
    ]),
  );
  expect(payments.edges.some((e) => e.inferred)).toBe(true);
  expect((await driver.list("eks"))[0]?.name).toBe("kube");
  for (const kind of [
    "eks",
    "schedule",
    "apprunner",
    "beanstalk",
    "amplify",
    "acm",
    "sns",
    "sqs",
    "dynamodb",
    "apigateway",
    "apigatewayv2",
    "rule",
    "route53",
    "alb",
  ] as const) {
    const inspected = await driver.inspect(kind, (await driver.list(kind))[0]!);
    expect(inspected.consoleUrl).toMatch(/^https:\/\/console\.aws\.amazon\.com\//);
    expect(inspected.id).toBeTruthy();
    expect(inspected.warnings).toEqual([]);
    expect(JSON.stringify(inspected)).not.toContain(secret);
    if (kind === "eks") expect(inspected.detail).toContain("1.33");
    if (kind === "apprunner") {
      expect(inspected.domains).toEqual(["demo.example.org"]);
      expect(inspected.detail).toBe("1 vCPU · 2048 MB");
    }
    if (kind === "amplify" || kind === "beanstalk") expect(inspected.components).toHaveLength(1);
  }
});

it("prices only eligible on-demand capacity and excludes Spot and stopped machines", async () => {
  const { driver, calls } = mockAccount();
  const instance = {
    InstanceType: "m5.large",
    State: { Name: "running" },
    PlatformDetails: "Linux/UNIX",
  };
  calls.DescribeInstancesCommand = {
    Reservations: [
      {
        Instances: [
          { ...instance, InstanceId: "i-priced" },
          { ...instance, InstanceId: "i-spot", InstanceLifecycle: "spot" },
          { ...instance, InstanceId: "i-stopped", State: { Name: "stopped" } },
        ],
      },
    ],
  };
  calls.DescribeServicesCommand = {
    services: [
      {
        serviceArn: service,
        serviceName: "web",
        clusterArn: cluster,
        taskDefinition: task,
        launchType: "FARGATE",
        desiredCount: 1,
        capacityProviderStrategy: [{ capacityProvider: "FARGATE_SPOT" }],
      },
    ],
  };
  const location = "US East (N. Virginia)";
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ [location]: { code: region, type: "AWS Region" } }))
      .mockResolvedValueOnce(
        Response.json({
          regions: {
            [location]: { a: { Unit: "Hrs", "Instance Type": "m5.large", price: "0.10" } },
          },
        }),
      ),
  );
  const { resources } = await driver.discovery!.scan(region, "key");
  expect(resources.find((r) => r.id === "i-priced")?.monthlyUsd).toBe(73);
  expect(
    resources
      .filter((r) => r.id === "i-spot" || r.id === "i-stopped" || r.kind === "ecs")
      .map((r) => r.monthlyUsd),
  ).toEqual([undefined, undefined, undefined]);
});

it("retries only timed out listings once and leaves persistent timeouts visible", async () => {
  const { driver, calls, commands } = mockAccount();
  const timeout = Object.assign(new Error(secret), { name: "TimeoutError" });
  const loadBalancers = calls.DescribeLoadBalancersCommand;
  let attempts = 0;
  Object.defineProperty(calls, "DescribeLoadBalancersCommand", {
    get() {
      if (++attempts === 1) throw timeout;
      return loadBalancers;
    },
  });
  calls.ListCertificatesCommand = timeout;
  calls.ListAppsCommand = denied;
  const page = await driver.discovery!.scan(region, "key");
  expect(commands.filter((name) => name === "DescribeLoadBalancersCommand")).toHaveLength(2);
  expect(commands.filter((name) => name === "ListCertificatesCommand")).toHaveLength(2);
  expect(commands.filter((name) => name === "ListAppsCommand")).toHaveLength(1);
  expect(page.resources.filter((node) => node.kind === "alb")).toHaveLength(1);
  expect(page.issues).toEqual(
    expect.arrayContaining([
      { source: "ACM certificates", reason: "timeout" },
      { source: "Amplify apps", reason: "denied" },
    ]),
  );
  expect(page.issues.some((issue) => issue.source === "Load balancers")).toBe(false);
  expect(JSON.stringify(page)).not.toContain(secret);
});

it("keeps successful RDS results while retrying an incomplete listing and reports the actual cause", async () => {
  const { driver, calls, commands } = mockAccount();
  calls.DescribeDBClustersCommand = Object.assign(new Error(secret), { name: "TimeoutError" });
  calls.DescribeServerlessCachesCommand = denied;
  const result = await driver.discovery!.scan(region, "key");
  expect(commands.filter((c) => c === "DescribeDBClustersCommand")).toHaveLength(2);
  expect(commands.filter((c) => c === "DescribeServerlessCachesCommand")).toHaveLength(1);
  expect(result.resources.some((r) => r.kind === "rds")).toBe(true);
  expect(result.issues).toEqual(
    expect.arrayContaining([
      { source: "RDS clusters", reason: "timeout" },
      { source: "ElastiCache serverless caches", reason: "denied" },
    ]),
  );
  expect(JSON.stringify(result.issues)).not.toContain(secret);
});

it("retains useful results after denial, repeated cursors and partial metadata, without leaking exceptions", async () => {
  const { driver, calls } = mockAccount();
  calls.DescribeRegionsCommand = denied;
  const scan = driver.discovery!;
  expect(await scan.plan()).toEqual({
    scopes: ["global", region],
    issues: [{ source: "AWS regions", reason: "denied" }],
  });
  calls.ListTablesCommand = { LastEvaluatedTableName: "loop" };
  calls.ListAppsCommand = denied;
  calls.DescribeTaskDefinitionCommand = denied;
  calls.DescribeDBClustersCommand = denied;
  const page = await scan.scan(region, "key");
  expect(page.resources.map((n) => n.kind)).toEqual(
    expect.arrayContaining(["ecs", "rds", "lambda"]),
  );
  expect(page.issues).toEqual(
    expect.arrayContaining([
      { source: "DynamoDB tables", reason: "limit" },
      { source: "Amplify apps", reason: "denied" },
    ]),
  );
  expect(JSON.stringify(page)).not.toContain(secret);
  await expect(scan.scan("not-a-region", "key")).rejects.toThrow();
  expect(functionRef("https://example.com/" + fn)).toBeUndefined();
});
