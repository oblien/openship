import { mergeServiceDeployEnv } from "@repo/core";
import { repos, seedOwner } from "../jobs/_harness";
import { RDSClient } from "@aws-sdk/client-rds";
import { EFSClient } from "@aws-sdk/client-efs";
import { ElastiCacheClient } from "@aws-sdk/client-elasticache";
import { ECSClient } from "@aws-sdk/client-ecs";
import { STSClient } from "@aws-sdk/client-sts";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { migrationRoutes } from "../../../src/modules/migration/migration.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
const app = new Hono()
  .onError(handleApiError)
  .route("/api/migration", migrationRoutes)
  .route("/api/projects", projectRoutes);
afterEach(() => vi.restoreAllMocks());
it("imports disjoint service groups, freezes their membership and converts a reviewed group to a private AWS draft", async () => {
  const { auth, orgId } = await seedOwner();
  const other = await seedOwner();
  const credential = await repos.credential.create({
    organizationId: orgId,
    name: "AWS test",
    provider: "aws-compute",
    publicFields: {
      defaultRegion: "us-east-1",
      administratorAccess: "on",
      roleArn: "arn:aws:iam::123456789012:role/openship",
    },
    secretsEnc: writeCredentialSecrets({}),
  });
  const config = { connectionId: credential.id, provider: "aws", kind: "ecs", region: "us-east-1" };
  const base = "arn:aws:ecs:us-east-1:123456789012:";
  const cluster = base + "cluster/shared-production";
  let names = ["shop-web", "shop-worker", "billing-api"];
  const getName = (v: string) => v.split("/").pop()!;
  const sts = vi.spyOn(STSClient.prototype, "send").mockRejectedValue(Error("STS unavailable"));
  vi.spyOn(RDSClient.prototype, "send").mockImplementation(async (cmd: any) =>
    cmd.constructor.name === "DescribeDBInstancesCommand"
      ? {
          DBInstances: [
            {
              DBInstanceIdentifier: "orders",
              DbiResourceId: "db-1",
              Endpoint: { Address: "orders.internal.example" },
            },
          ],
        }
      : { DBClusters: [] },
  );
  vi.spyOn(EFSClient.prototype, "send").mockResolvedValue({
    FileSystems: [{ FileSystemId: "fs-1", Name: "uploads" }],
  } as never);
  vi.spyOn(ElastiCacheClient.prototype, "send").mockResolvedValue({} as never);
  let revision = 1;
  let running = 1;
  let extra = false;
  const commands = new Set<string>();
  const writes: unknown[] = [];
  vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (cmd: any) => {
    commands.add(cmd.constructor.name);
    switch (cmd.constructor.name) {
      case "ListClustersCommand":
        return { clusterArns: [cluster] };
      case "ListTaskDefinitionsCommand":
        return {
          taskDefinitionArns: [
            base + "task-definition/shop-web:2",
            base + "task-definition/shop-web-unrelated:8",
          ],
        };
      case "UpdateServiceCommand":
        writes.push(cmd.input);
        return {};
      case "ListServicesCommand":
        return { serviceArns: names.map((n) => base + "service/shared-production/" + n) };
      case "DescribeServicesCommand":
        return {
          services: cmd.input.services.map((serviceArn: string) => ({
            serviceArn,
            serviceName: getName(serviceArn),
            status: "ACTIVE",
            clusterArn: cluster,
            createdAt: new Date("2025-01-01T00:00:00.000Z"),
            schedulingStrategy: "REPLICA",
            deploymentController: { type: "ECS" },
            deploymentConfiguration: { minimumHealthyPercent: 100, maximumPercent: 200 },
            taskDefinition: base + "task-definition/" + getName(serviceArn) + ":" + revision,
            runningCount: running,
            desiredCount: 1,
            launchType: "FARGATE",
            deployments: [
              { id: "ecs-svc/" + getName(serviceArn), status: running ? "PRIMARY" : "IN_PROGRESS" },
            ],
          })),
        };
      case "DescribeTaskDefinitionCommand": {
        const name = getName(cmd.input.taskDefinition).split(":")[0];
        return {
          taskDefinition: {
            cpu: "512",
            memory: "1024",
            containerDefinitions: [
              {
                name,
                image: "org/" + name + ":v1",
                environment: [
                  {
                    name: name.startsWith("shop") ? "SHOP_URL" : "BILLING_URL",
                    value: "postgres://user:redacted-fixture@orders.internal.example:5432/order",
                  },
                ],
                secrets: [{ name: "PASSWORD", valueFrom: "redacted-fixture" }],
                portMappings: name.endsWith("worker") ? [] : [{ containerPort: 3000 }],
              },
              ...(extra
                ? [
                    {
                      name: "sidecar",
                      image: "example/monitor:latest",
                      environment: [{ name: "MONITOR_TOKEN", value: "redacted-fixture" }],
                    },
                  ]
                : []),
            ],
          },
        };
      }
      default:
        throw Error("unexpected command " + cmd.constructor.name);
    }
  });
  async function send(op: string, input: object, headers = auth) {
    const r = await app.request("/api/migration/providers/" + op, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const data = await r.json();
    return { status: r.status, data };
  }
  const inventory = await send("inventory", config);
  expect(inventory).toMatchObject({ status: 200, data: [{ id: cluster }] });
  const input = { ...config, resourceId: cluster };

  const discovery = await send("review", input);
  expect(discovery.status).toBe(200);
  expect(discovery.data.deployment.ecs.services).toHaveLength(3);
  expect(JSON.stringify(discovery.data)).not.toContain("redacted-fixture");
  expect(
    (await send("import", { ...input, name: "Whole", proof: discovery.data.proof })).status,
  ).toBe(400);
  const shop = {
    ...input,
    ecs: {
      services: names.slice(0, 2),
      resources: [{ kind: "rds", id: "db-1", services: ["shop-web"] }],
    },
  };
  expect((await send("review", shop, other.auth)).status).toBeGreaterThanOrEqual(400);
  const review = await send("review", shop);
  expect(review.status).toBe(200);
  const view = review.data.deployment;
  expect(view.variables).toEqual(["PASSWORD", "SHOP_URL"]);
  expect(view.ecs.resources).toMatchObject([{ name: "orders", services: ["shop-web"] }]);
  expect(JSON.stringify(view)).not.toMatch(/billing|redacted-fixture|orders\.internal|uploads/);
  const save = { ...shop, name: "Shop", proof: review.data.proof };
  expect(
    (await send("import", { ...save, ecs: { services: ["billing-api"], resources: [] } })).status,
  ).toBe(409);
  expect((await send("import", { ...save, ecs: { ...shop.ecs, resources: [] } })).status).toBe(409);
  expect(
    (await send("review", { ...shop, ecs: { ...shop.ecs, services: ["billing-api"] } })).status,
  ).toBe(400);
  expect(
    (await send("review", { ...shop, ecs: { services: ["not-in-cluster"], resources: [] } }))
      .status,
  ).toBeGreaterThanOrEqual(400);
  revision++;
  expect((await send("import", save)).status).toBe(409);
  revision--;
  const imported = await send("import", save);
  expect(imported.status).toBe(200);
  const project = (await repos.project.findById(imported.data.projectId))!;
  expect(project.awsRelease).toBeNull();
  const link = { projectId: project.id, identity: project.providerImport!.identity };
  const next = await send("review", input);
  expect(
    next.data.deployment.ecs.services.filter((s: any) => s.projectId === project.id),
  ).toHaveLength(2);
  const billing = { ...input, ecs: { services: ["billing-api"], resources: [] } };
  const conflicting = { ...input, ecs: { services: ["shop-web", "billing-api"], resources: [] } };
  for (const [candidate, status] of [
    [conflicting, 409],
    [billing, 200],
  ] as const) {
    const check = await send("review", candidate);
    expect(
      (await send("import", { ...candidate, name: "Billing", proof: check.data.proof })).status,
    ).toBe(status);
  }
  names.push("billing-worker");
  const sync = await send("refresh", link);
  expect(sync.status).toBe(200);
  expect(sync.data.ecs.services.map((s: any) => s.name)).toEqual(["shop-web", "shop-worker"]);
  expect(JSON.stringify(sync.data)).not.toMatch(/billing|redacted-fixture/);
  const target = { ...link, service: "shop-web" };
  const controls = await send("controls", target);
  expect(controls.data.controls.map((c: any) => c.kind)).toEqual(["scale", "redeploy", "release"]);
  expect(controls.data.controls[2].choices.map((v: any) => v.id)).toEqual(["2"]);
  expect((await send("controls", { ...link, service: "billing-api" })).status).toBe(400);
  const change = {
    ...target,
    kind: "scale",
    target: "shop-web",
    value: "2",
    proof: controls.data.proof,
    confirmed: true,
  };
  expect((await send("change", change, other.auth)).status).toBe(404);
  expect((await send("change", { ...change, value: "0" })).status).toBe(400);
  expect((await send("change", { ...change, service: "shop-worker" })).status).toBe(409);
  expect((await send("change", { ...change, kind: "release", value: "8" })).status).toBe(400);
  expect(writes).toEqual([]);
  const racing = await Promise.all([send("change", change), send("change", change)]);
  expect(racing.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(writes).toEqual([
    { cluster, service: base + "service/shared-production/shop-web", desiredCount: 2 },
  ]);
  expect((await send("change", change)).status).toBe(409);
  running = 0;
  expect((await send("controls", target)).data.controls).toEqual([]);
  const converted = await send("import", { ...save, name: "Shop draft", asDraft: true });
  expect(converted).toMatchObject({ status: 200 });
  const draft = await repos.project.findById(converted.data.projectId);
  expect(draft).toMatchObject({
    awsRelease: {
      kind: "compose",
      compose: {
        confirmed: false,
        services: { "shop-web": { cpu: 512, memory: 1024, replicas: 1, target: "fargate" } },
      },
    },
    providerImport: null,
    activeDeploymentId: null,
    autoDeploy: false,
  });
  const info = await app.request("/api/projects/" + draft!.id + "/info", { headers: auth });
  expect(info.status).toBe(200);
  expect((await info.json()).data.project).toMatchObject({
    projectType: "services",
    deployTarget: "aws",
    latestDeploymentId: null,
    awsRelease: { kind: "compose", compose: { confirmed: false } },
  });
  const rows = await repos.service.listByProject(converted.data.projectId);
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.name === "shop-web")).toMatchObject({
    image: "org/shop-web:v1",
    exposed: false,
    ports: ["3000"],
    advanced: { environmentTemplateKeys: ["PASSWORD", "SHOP_URL"] },
  });
  expect(JSON.stringify(rows)).not.toMatch(/billing|redacted-fixture|orders\.internal/);
  const web = rows.find((r) => r.name === "shop-web")!;
  const layers = {
    project: {},
    frozen: {},
    inline: web.environment!,
    templateKeys: web.advanced!.environmentTemplateKeys,
  };
  expect(mergeServiceDeployEnv({ ...layers, service: {} }, false).missingRequired).toHaveLength(2);
  const supplied = { PASSWORD: "entered", SHOP_URL: "https://test.example" };
  expect(mergeServiceDeployEnv({ ...layers, service: supplied }, false)).toMatchObject({
    env: supplied,
    missingRequired: [],
  });
  extra = true;
  const sidecars = await send("review", shop);
  const snapshot = { ...save, name: "Sidecar draft", proof: sidecars.data.proof, asDraft: true };
  expect((await send("import", snapshot)).status).toBe(400);
  expect(
    (
      await send("import", {
        ...snapshot,
        containers: [{ service: "other", container: "sidecar" }],
      })
    ).status,
  ).toBe(400);
  const explicit = await send("import", {
    ...snapshot,
    containers: shop.ecs.services.map((service) => ({ service, container: service })),
  });
  expect(explicit.status).toBe(200);
  expect(JSON.stringify(await repos.service.listByProject(explicit.data.projectId))).not.toMatch(
    /MONITOR_TOKEN|monitor:latest/,
  );
  names = names.filter((n) => n !== "shop-web");
  expect((await send("refresh", link)).status).toBeGreaterThanOrEqual(400);
  expect(
    (await repos.project.findById(link.projectId))?.providerImport?.ecs?.services,
  ).toHaveLength(2);
  expect((await send("unlink", link)).status).toBe(200);
  expect(await repos.project.findById(link.projectId)).toBeUndefined();
  expect(await repos.project.findById(converted.data.projectId)).toBeTruthy();
  expect(sts).not.toHaveBeenCalled();
  expect([...commands].sort()).toEqual([
    "DescribeServicesCommand",
    "DescribeTaskDefinitionCommand",
    "ListClustersCommand",
    "ListServicesCommand",
    "ListTaskDefinitionsCommand",
    "UpdateServiceCommand",
  ]);
});
