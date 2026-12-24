import { afterEach, expect, it, vi } from "vitest";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { ECSClient } from "@aws-sdk/client-ecs";
import { awsImports } from "./import";
import type { ProviderImport } from "@repo/core";
const driver = awsImports({
  roleArn: "arn:aws:iam::123456789012:role/demo",
  externalId: "test",
  region: "us-east-1",
});
const link: ProviderImport = {
  provider: "aws",
  kind: "lambda",
  id: "function",
  identity: "key",
  name: "app",
  status: "Active",
  credentialId: "aws",
  variables: [],
  releases: [],
  domains: [],
  components: [],
  warnings: [],
  consoleUrl: "",
  syncedAt: "now",
};
afterEach(() => vi.restoreAllMocks());
it("can move a manually managed Lambda Web endpoint without changing its auth or replacing the function", async () => {
  const writes: unknown[] = [];
  const endpoint = {
    endpointArn: "arn:endpoint",
    endpointName: "live",
    autoDeploymentMode: "Disabled",
    state: "Active",
    revisionWeights: [{ revisionId: "old", weight: 100 }],
  };
  vi.spyOn(LambdaWebClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "ListWebFunctionEndpointsCommand")
      return {
        endpoints: [
          endpoint,
          { ...endpoint, endpointName: "automated", autoDeploymentMode: "LatestRevision" },
        ],
      };
    writes.push(cmd.input);
    return {};
  });
  const ops = await driver.operations!({
    ...link,
    kind: "lambda-web",
    releases: [
      { id: "new", detail: "Active" },
      { id: "bad", detail: "Failed" },
    ],
  });
  expect(ops.map((o) => o.control)).toEqual([
    { kind: "release", target: "live", current: "old", choices: [{ id: "new" }] },
  ]);
  await ops[0]!.apply("new", "test");
  expect(writes).toEqual([
    {
      functionName: link.name,
      endpointName: "live",
      revisionWeights: [{ revisionId: "new", weight: 100 }],
    },
  ]);
});

it("promotes an existing Lambda alias with optimistic concurrency and leaves weighted traffic alone", async () => {
  const writes: unknown[] = [];
  vi.spyOn(LambdaClient.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "ListAliasesCommand":
        return {
          Aliases: [
            { Name: "prod", RevisionId: "lock", FunctionVersion: "2" },
            {
              Name: "weighted",
              RevisionId: "version",
              FunctionVersion: "2",
              RoutingConfig: { AdditionalVersionWeights: { "1": 0.2 } },
            },
          ],
        };
      case "ListVersionsByFunctionCommand":
        return { Versions: [{ Version: "$LATEST" }, { Version: "1" }, { Version: "2" }] };
      case "UpdateAliasCommand":
        writes.push(cmd.input);
        return {};
      default:
        throw Error("unexpected command");
    }
  });
  const ops = await driver.operations!(link);
  expect(ops.map((o) => o.control)).toEqual([
    { kind: "release", target: "prod", current: "2", choices: [{ id: "1" }] },
  ]);
  await ops[0]!.apply("1", "proof");
  expect(writes).toEqual([
    { FunctionName: link.id, Name: "prod", RevisionId: "lock", FunctionVersion: "1" },
  ]);
});
it("invalidates only the linked CloudFront distribution with an idempotent caller reference", async () => {
  const send = vi.spyOn(CloudFrontClient.prototype, "send").mockResolvedValue({} as never);
  const ops = await driver.operations!({
    ...link,
    kind: "cloudfront",
    revision: "etag",
    status: "Deployed",
  });
  await ops[0]!.apply(undefined, "operation-id");
  expect(send.mock.calls[0]?.[0].input).toEqual({
    DistributionId: link.id,
    InvalidationBatch: { CallerReference: "operation-id", Paths: { Quantity: 1, Items: ["/*"] } },
  });
});
it("targets one service ARN and blocks unsafe ECS replacements or deployments in progress", async () => {
  const service = {
    name: "web",
    createdAt: new Date(50).toISOString(),
    id: "service/cluster/web",
    revision: "arn:aws:ecs:us-east-1:123456789012:task-definition/web:2",
    desired: 1,
    running: 1,
    launch: "FARGATE",
    containers: [],
    routes: [],
    dependsOn: [],
  };
  const item = { ...link, kind: "ecs" as const, ecs: { services: [service], resources: [] } };
  const s = {
    status: "ACTIVE",
    serviceArn: service.id,
    clusterArn: link.id,
    createdAt: new Date(50),
    taskDefinition: service.revision,
    schedulingStrategy: "REPLICA",
    deploymentController: { type: "ECS" },
    deploymentConfiguration: { minimumHealthyPercent: 100, maximumPercent: 200 },
    desiredCount: 1,
    runningCount: 1,
    deployments: [{ id: "primary", status: "PRIMARY", rolloutState: "COMPLETED" }],
  };
  const writes: unknown[] = [];
  vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    switch (cmd.constructor.name) {
      case "DescribeServicesCommand":
        return { services: [s] };
      case "ListTaskDefinitionsCommand":
        return {
          taskDefinitionArns: [
            service.revision.replace("web:2", "web:3"),
            service.revision.replace("web:2", "web-preview:1"),
          ],
        };
      case "UpdateServiceCommand":
        writes.push(cmd.input);
        return {};
      default:
        throw Error("unexpected command");
    }
  });
  const ops = await driver.operations!(item, "web");
  await ops.find((op) => op.control.kind === "release")!.apply("3", "key");
  await ops.find((op) => op.control.kind === "redeploy")!.apply(undefined, "key");
  expect(writes).toEqual([
    { service: service.id, cluster: link.id, taskDefinition: service.revision.replace(":2", ":3") },
    { service: service.id, cluster: link.id, forceNewDeployment: true },
  ]);
  s.deploymentConfiguration.minimumHealthyPercent = 50;
  expect((await driver.operations!(item, "web")).map((o) => o.control.kind)).toEqual(["scale"]);
  s.deployments[0]!.rolloutState = "IN_PROGRESS";
  expect(await driver.operations!(item, "web")).toEqual([]);
  s.createdAt = new Date(100);
  await expect(driver.operations!(item, "web")).rejects.toThrow("Refresh");
});
