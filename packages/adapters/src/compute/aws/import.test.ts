import { afterEach, expect, it, vi } from "vitest";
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
import { awsImports } from "./import";

const config = {
  roleArn: "arn:aws:iam::123456789012:role/openship",
  externalId: "fixture",
  region: "us-east-1",
};
const secret = "fixture-secret";
afterEach(() => vi.restoreAllMocks());

it("paginates Lambda inventory, ignores code and values and only reads the selected function", async () => {
  const send = vi.spyOn(LambdaClient.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "ListFunctionsCommand":
        return cmd.input.Marker
          ? {
              Functions: [
                {
                  FunctionName: "app",
                  FunctionArn: "arn",
                  Runtime: "nodejs22.x",
                  Environment: { Variables: { KEY: secret } },
                },
              ],
            }
          : { NextMarker: "next" };
      case "GetFunctionConfigurationCommand":
        expect(cmd.input.FunctionName).toBe("arn");
        return {
          Environment: { Variables: { KEY: secret } },
          RevisionId: "v2",
          MemorySize: 128,
          Timeout: 3,
        };
      case "GetFunctionUrlConfigCommand":
        return { FunctionUrl: "https://api.example.com/" };
      case "ListVersionsByFunctionCommand":
        return { Versions: [{ Version: "3", Description: secret }] };
      default:
        throw new Error(cmd.constructor.name);
    }
  });
  const driver = awsImports(config);
  const list = await driver.list("lambda");
  const view = await driver.inspect("lambda", list[0]!);
  expect(view).toMatchObject({
    name: "app",
    revision: "v2",
    variables: ["KEY"],
    domains: ["api.example.com"],
    releases: [{ id: "3" }],
  });
  expect(JSON.stringify({ list, view })).not.toContain(secret);
  expect(send).toHaveBeenCalledTimes(5);
});

it("inspects CloudFront origins and aliases without forwarding origin headers", async () => {
  vi.spyOn(CloudFrontClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "ListDistributionsCommand")
      return {
        DistributionList: {
          Items: [
            {
              Id: "ABC",
              Enabled: true,
              DomainName: "cdn.cloudfront.net",
              Aliases: { Items: ["shop.example.com"] },
            },
          ],
        },
      };
    return {
      ETag: "revision",
      Distribution: {
        DomainName: "cdn.cloudfront.net",
        DistributionConfig: {
          Aliases: { Items: ["shop.example.com", "*.example.com", "javascript:invalid"] },
          Origins: {
            Items: [
              {
                DomainName: "assets.s3.amazonaws.com",
                S3OriginConfig: {},
                CustomHeaders: { Items: [{ HeaderValue: secret }] },
              },
            ],
          },
        },
      },
    };
  });
  const driver = awsImports(config);
  const view = await driver.inspect("cloudfront", (await driver.list("cloudfront"))[0]!);
  expect(view).toMatchObject({
    revision: "revision",
    domains: ["shop.example.com", "cdn.cloudfront.net"],
    components: [{ name: "assets.s3.amazonaws.com", detail: "S3 origin" }],
  });
  expect(JSON.stringify(view)).not.toContain(secret);
});

it("reads ECS services in batches of ten and only exports names from tasks", async () => {
  const batches: number[] = [];
  for (const Client of [RDSClient, ElastiCacheClient, EFSClient]) {
    vi.spyOn(Client.prototype, "send").mockRejectedValue(new Error("no data permissions"));
  }
  vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "ListClustersCommand":
        return { clusterArns: ["arn:cluster/demo"] };
      case "ListServicesCommand":
        return { serviceArns: Array.from({ length: 12 }, (_, i) => "svc-" + i) };
      case "DescribeServicesCommand":
        batches.push(cmd.input.services.length);
        return {
          services: cmd.input.services.map((serviceName: string) => ({
            serviceName,
            taskDefinition: "app",
            runningCount: 1,
            desiredCount: 2,
          })),
        };
      case "DescribeTaskDefinitionCommand":
        return {
          taskDefinition: {
            containerDefinitions: [
              {
                name: "app",
                command: [secret],
                secrets: [{ name: "DB_URL", valueFrom: secret }],
                environment: [{ name: "HOST", value: secret }],
              },
            ],
          },
        };
      default:
        throw new Error(cmd.constructor.name);
    }
  });
  const driver = awsImports(config);
  const view = await driver.inspect("ecs", (await driver.list("ecs"))[0]!);
  expect(view.variables).toEqual(["DB_URL", "HOST"]);
  expect(view.components).toHaveLength(12);
  expect(batches).toEqual([10, 2]);
  expect(JSON.stringify(view)).not.toContain(secret);
});

it("checks S3 website configuration within the requested account and region", async () => {
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "ListBucketsCommand") {
      expect(cmd.input.BucketRegion).toBe(config.region);
      return { Buckets: [{ Name: "private" }, { Name: "public" }] };
    }
    expect(cmd.input.ExpectedBucketOwner).toBe("123456789012");
    if (cmd.input.Bucket === "private")
      throw Object.assign(new Error(), { name: "NoSuchWebsiteConfiguration" });
    return { IndexDocument: { Suffix: "index.html" } };
  });
  expect(await awsImports(config).list("s3")).toEqual([
    expect.objectContaining({ id: "public", detail: "index.html" }),
  ]);
});

it("uses the existing EC2 inventory and projects safe metadata for managed resources and Web Functions", async () => {
  vi.spyOn(EC2Client.prototype, "send").mockResolvedValue({
    Reservations: [{ Instances: [{ InstanceId: "i-1", PrivateIpAddress: secret }] }],
  } as never);
  vi.spyOn(RDSClient.prototype, "send").mockResolvedValue({
    DBInstances: [
      {
        DbiResourceId: "db-id",
        DBInstanceIdentifier: "db",
        MasterUsername: secret,
        Engine: "postgres",
      },
    ],
  } as never);
  vi.spyOn(EFSClient.prototype, "send").mockResolvedValue({
    FileSystems: [{ FileSystemId: "fs", OwnerId: secret }],
  } as never);
  vi.spyOn(ElastiCacheClient.prototype, "send").mockImplementation(async (cmd: any) =>
    cmd.constructor.name === "DescribeServerlessCachesCommand"
      ? {
          ServerlessCaches: [
            { ARN: "serverless", ServerlessCacheName: "sessions", Engine: "valkey" },
          ],
        }
      : {
          ReplicationGroups: [
            { ARN: "group", ReplicationGroupId: "cache", AuthTokenLastModifiedDate: secret },
          ],
        },
  );
  vi.spyOn(LambdaWebClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "ListWebFunctionsCommand")
      return { functions: [{ functionName: "web", functionArn: "arn" }] };
    if (cmd.constructor.name === "ListWebFunctionEndpointsCommand")
      return {
        endpoints: [
          {
            domainName: "demo.example.org",
            endpointName: "live",
            state: "Active",
            authType: "ApplicationManaged",
          },
        ],
      };
    return { revisions: [{ revisionId: "v1", description: secret }] };
  });
  const driver = awsImports(config);
  for (const kind of ["ec2", "rds", "efs", "elasticache", "lambda-web"] as const) {
    const items = await driver.list(kind);
    expect(items).toHaveLength(kind === "elasticache" ? 2 : 1);
    const view = await driver.inspect(kind, items[0]!);
    expect(JSON.stringify({ items, view })).not.toContain(secret);
    if (kind === "lambda-web")
      expect(view).toMatchObject({ domains: ["demo.example.org"], releases: [{ id: "v1" }] });
  }
});

it("limits discovery to the selected tasks and target groups and retains partial data permissions", async () => {
  const cluster = "cluster/shared";
  const described: string[] = [];
  const serviceArns = ["api", "worker", "unrelated"].map((name) => "service/shared/" + name);
  const target = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/web/t1";
  const calls = vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "ListServicesCommand":
        return cmd.input.nextToken
          ? { serviceArns: serviceArns.slice(1) }
          : { serviceArns: serviceArns.slice(0, 1), nextToken: "more" };
      case "DescribeServicesCommand":
        return {
          services: cmd.input.services.map((serviceArn: string) => {
            described.push(serviceArn);
            const serviceName = serviceArn.split("/").pop();
            return {
              serviceName,
              clusterArn: cluster,
              serviceArn,
              taskDefinition: "task-" + serviceName,
              desiredCount: 2,
              runningCount: 1,
              capacityProviderStrategy: [{ capacityProvider: "FARGATE_SPOT" }],
              loadBalancers:
                serviceName === "api"
                  ? [{ targetGroupArn: target, containerName: "app", containerPort: 8080 }]
                  : [],
              deployments: [
                {
                  id: "deploy-" + serviceName,
                  status: "PRIMARY",
                  serviceConnectConfiguration: {
                    services: [{ clientAliases: [{ dnsName: serviceName + ".internal" }] }],
                  },
                },
              ],
            };
          }),
        };
      case "DescribeTaskDefinitionCommand": {
        const api = cmd.input.taskDefinition === "task-api";
        return {
          taskDefinition: {
            cpu: "256",
            memory: "512",
            volumes: [{ name: "shared", efsVolumeConfiguration: { fileSystemId: "fs-1" } }],
            containerDefinitions: [
              {
                name: "app",
                image: "app:v2",
                portMappings: [{ containerPort: 8080 }],
                entryPoint: [secret],
                environment: api
                  ? [
                      {
                        name: "DATABASE",
                        value: "postgres://user:" + secret + "@orders.internal:5432/shop",
                      },
                      { name: "HOST", value: "https://worker.internal/api" },
                      { name: "CACHE", value: "rediss://cache.internal:6380" },
                    ]
                  : [{ name: "REDIRECT", value: "https://example.com/?return=orders.internal" }],
                mountPoints: api ? [{ sourceVolume: "shared" }] : [],
                secrets: [{ name: "PRIVATE_KEY", valueFrom: secret }],
              },
              {
                name: "proxy",
                image: "https://user:" + secret + "@example.test",
                command: [secret],
              },
            ],
          },
        };
      }
      default:
        throw Error("Unexpected call");
    }
  });
  vi.spyOn(RDSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "DescribeDBClustersCommand")
      throw Object.assign(Error(secret), { name: "AccessDenied" });
    return {
      DBInstances: [
        {
          DbiResourceId: "db1",
          DBInstanceIdentifier: "orders",
          Endpoint: { Address: "orders.internal" },
        },
      ],
    };
  });
  vi.spyOn(ElastiCacheClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "DescribeReplicationGroupsCommand") throw Error(secret);
    return {
      ServerlessCaches: [
        {
          ARN: "cache",
          ServerlessCacheName: "sessions",
          Engine: "valkey",
          Endpoint: { Address: "cache.internal" },
        },
      ],
    };
  });
  vi.spyOn(EFSClient.prototype, "send").mockResolvedValue({
    FileSystems: [{ FileSystemId: "fs-1", Name: "uploads" }],
  } as never);
  vi.spyOn(ElasticLoadBalancingV2Client.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "DescribeTargetGroupsCommand":
        expect(cmd.input.TargetGroupArns).toEqual([target]);
        return { TargetGroups: [{ LoadBalancerArns: ["lb"] }] };
      case "DescribeListenersCommand":
        return {
          Listeners: [
            {
              ListenerArn: "secure",
              Port: 443,
              Protocol: "HTTPS",
              DefaultActions: [{ Type: "forward", TargetGroupArn: "other" }],
            },
          ],
        };
      case "DescribeRulesCommand":
        return {
          Rules: [
            {
              Actions: [
                { Type: "forward", ForwardConfig: { TargetGroups: [{ TargetGroupArn: target }] } },
              ],
              Conditions: [
                { Field: "path-pattern", Values: ["/api/*"] },
                { Field: "host-header", Values: ["api.example.org"] },
                { Field: "http-header", Values: [secret] },
                { Field: "query-string", Values: [secret] },
              ],
            },
            {
              Actions: [{ Type: "forward", TargetGroupArn: "other" }],
              Conditions: [{ Field: "host-header", Values: ["other.example.org"] }],
            },
          ],
        };
      default:
        throw Error("Unexpected ELB call");
    }
  });
  const driver = awsImports(config);
  const item = { id: cluster, name: "shared", status: "Active" };
  const discovery = await driver.inspect("ecs", item);
  expect(discovery.ecs?.resources).toMatchObject([
    { kind: "rds", services: ["api"] },
    { kind: "elasticache", services: ["api"] },
    { kind: "efs", services: ["api"] },
  ]);
  expect(discovery.warnings).toHaveLength(2);
  described.length = 0;
  const view = await driver.inspect("ecs", item, {
    services: ["worker", "api"],
    resources: [{ kind: "efs", id: "fs-1", services: ["worker"] }],
  });
  expect(described).toEqual(serviceArns.slice(0, 2));
  expect(view.ecs?.services[0]).toMatchObject({
    name: "api",
    launch: "FARGATE_SPOT",
    cpu: 256,
    memory: 512,
    dependsOn: ["worker"],
    routes: [
      {
        target: "web",
        container: "app",
        port: 8080,
        rules: ["HTTPS · 443 · /api/* · api.example.org"],
      },
    ],
  });
  expect(view.ecs?.resources).toMatchObject([{ kind: "efs", services: ["worker"] }]);
  expect(JSON.stringify([discovery, view])).not.toMatch(
    /fixture-secret|orders\.internal|cache\.internal|other\.example/,
  );
  expect(JSON.stringify(view)).not.toMatch(/unrelated|sessions|orders/);
  expect(calls.mock.calls.every(([cmd]) => /^(List|Describe)/.test(cmd.constructor.name))).toBe(
    true,
  );
  await expect(
    driver.inspect("ecs", item, {
      services: ["api"],
      resources: [{ kind: "efs", id: "fs-1", services: ["unrelated"] }],
    }),
  ).rejects.toThrow();
  await expect(
    driver.inspect("ecs", item, {
      services: ["api"],
      resources: [{ kind: "efs", id: "missing", services: ["api"] }],
    }),
  ).rejects.toThrow();
});
