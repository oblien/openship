import { mergeServiceDeployEnv } from "@repo/core";
import { repos, seedOwner } from "../jobs/_harness";
import { RDSClient } from "@aws-sdk/client-rds";
import { EFSClient } from "@aws-sdk/client-efs";
import { ElastiCacheClient } from "@aws-sdk/client-elasticache";
import { EC2Client } from "@aws-sdk/client-ec2";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { Route53Client } from "@aws-sdk/client-route-53";
import { EKSClient } from "@aws-sdk/client-eks";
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
  const shopPath = "/api/projects/" + project.id;
  const shopInfo = await (await app.request(shopPath + "/info", { headers: auth })).json();
  expect(shopInfo.data.project).toMatchObject({
    projectType: "services",
    deployTarget: "aws",
    hasMultipleServices: true,
  });
  expect(shopInfo.data.project.serviceCount).toBe(2 + shop.ecs.resources.length);
  const topology = await (
    await app.request(shopPath + "/topology/delivery", { headers: auth })
  ).json();
  expect(topology.nodes.filter((n: any) => n.service === "ecs").map((n: any) => n.name)).toEqual([
    "shop-web",
    "shop-worker",
  ]);
  expect(topology.routes.length).toBeGreaterThan(0);
  const clusterKey = project.providerImport!.clusterIdentity!;
  expect(await repos.project.discoveryLinks(orgId, [clusterKey])).toEqual([
    { id: project.id, identity: clusterKey, services: ["shop-web", "shop-worker"] },
  ]);
  expect(await repos.project.discoveryLinks(other.orgId, [clusterKey])).toEqual([]);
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

it("scopes signed account scans to the connection and binds in-place related references to the review", async () => {
  const { auth, orgId } = await seedOwner();
  const other = await seedOwner();
  const connect = () =>
    repos.credential.create({
      organizationId: orgId,
      name: "AWS " + crypto.randomUUID(),
      provider: "aws-compute",
      publicFields: {
        defaultRegion: "us-east-1",
        roleArn: "arn:aws:iam::123456789012:role/openship",
      },
      secretsEnc: writeCredentialSecrets({}),
    });
  const credential = await connect();
  const sameAccount = await connect();
  const input = { provider: "aws", connectionId: credential.id };
  async function send(op: string, body: object, headers = auth) {
    const r = await app.request("/api/migration/providers/" + op, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  }
  const ec2 = vi.spyOn(EC2Client.prototype, "send").mockResolvedValue({
    Regions: [{ RegionName: "us-east-1" }, { RegionName: "us-west-2" }],
  } as never);
  const cloudfront = vi
    .spyOn(CloudFrontClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === "ListDistributionsCommand")
        return {
          DistributionList: {
            Items: [{ Id: "DIST", DomainName: "demo.cloudfront.net", Enabled: true }],
          },
        };
      if (cmd.constructor.name === "GetDistributionCommand")
        return {
          Distribution: {
            DomainName: "demo.cloudfront.net",
            DistributionConfig: {
              Origins: { Items: [{ DomainName: "origin.demo.test" }] },
            },
          },
          ETag: "rev1",
        };
      throw new Error("Unexpected operation");
    });
  vi.spyOn(Route53Client.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "ListHostedZonesCommand")
      return { HostedZones: [{ Id: "/hostedzone/ZONE", Name: "demo.test." }] };
    if (cmd.constructor.name === "ListResourceRecordSetsCommand")
      return {
        ResourceRecordSets: [{ Type: "TXT", ResourceRecords: [{ Value: "private-data" }] }],
      };
    throw new Error("Unexpected operation");
  });
  const eks = vi
    .spyOn(EKSClient.prototype, "send")
    .mockResolvedValue({ clusters: ["apps"] } as never);
  expect((await send("discover", input, other.auth)).status).toBeGreaterThanOrEqual(400);
  expect(ec2).not.toHaveBeenCalled();
  const plan = await send("discover", input);
  expect(plan.status).toBe(200);
  expect(plan.data.pages.map((p: any) => p.scope)).toEqual(["global", "us-east-1", "us-west-2"]);
  const page = plan.data.pages[0];
  expect((await send("discover", { ...input, page: { ...page, scope: "us-west-2" } })).status).toBe(
    409,
  );
  expect((await send("discover", { ...input, page, connectionId: sameAccount.id })).status).toBe(
    409,
  );
  expect((await send("discover", { ...input, page }, other.auth)).status).toBeGreaterThanOrEqual(
    400,
  );
  const now = vi.spyOn(Date, "now").mockReturnValue(Number(page.ticket.split(".")[0]) + 1);
  try {
    expect((await send("discover", { ...input, page })).status).toBe(409);
  } finally {
    now.mockRestore();
  }
  expect(cloudfront).not.toHaveBeenCalled();
  const result = await send("discover", { ...input, page });
  expect(result.status).toBe(200);
  expect(result.data.resources.map((n: any) => n.kind).sort()).toEqual(["cloudfront", "route53"]);
  expect(JSON.stringify(result.data)).not.toContain("private-data");
  const ref = { kind: "route53", id: "ZONE" };
  for (const kind of ["acm", "route53", "efs", "sqs", "ec2", "eks", "alb", "rds"]) {
    const invalid = {
      ...input,
      kind,
      resourceId: ref.id,
      related: [{ kind: "cloudfront", id: "DIST" }],
    };
    expect((await send("review", invalid)).status).toBe(400);
    expect((await send("import", { ...invalid, name: "Invalid", proof: "invalid" })).status).toBe(
      400,
    );
  }
  const source = {
    ...input,
    kind: "cloudfront",
    resourceId: "DIST",
    related: [
      ref,
      { kind: "eks", id: "arn:aws:eks:us-west-2:123456789012:cluster/apps", region: "us-west-2" },
    ],
  };
  for (const related of [
    [ref, ref],
    [{ ...ref, region: "us-east-1" }],
    [{ kind: "cloudfront", id: "DIST" }],
    [{ kind: "worker", id: "foreign" }],
    [{ ...ref, detail: "injected" }],
  ]) {
    expect((await send("review", { ...source, related })).status).toBeGreaterThanOrEqual(400);
  }
  const reviewed = await send("review", source);
  expect(reviewed).toMatchObject({
    status: 200,
    data: {
      deployment: {
        related: [
          { kind: "eks", name: "apps" },
          { ...ref, name: "demo.test" },
        ],
      },
    },
  });
  const confirm = { ...source, name: "My site", proof: reviewed.data.proof };
  expect((await send("import", { ...confirm, related: [ref] })).status).toBe(409);
  const saved = await send("import", confirm);
  expect(saved.status).toBe(200);
  const { projectId } = saved.data;
  const row = await repos.project.findById(projectId);
  expect(row).toMatchObject({
    organizationId: orgId,
    autoDeploy: false,
    serverId: null,
    awsRelease: null,
    workloadType: "static",
    hasBuild: false,
    hasServer: false,
    providerImport: { kind: "cloudfront", related: reviewed.data.deployment.related },
  });
  const repeated = await send("discover", { ...input, page });
  expect(repeated.data.resources.find((n: any) => n.kind === "cloudfront").projectId).toBe(
    projectId,
  );
  expect(repeated.data.resources.find((n: any) => n.kind === "route53").projectId).toBeUndefined();
  const target = "/api/projects/" + projectId;
  const info = await (await app.request(target + "/info", { headers: auth })).json();
  expect(info.data.project).toMatchObject({
    projectType: "app",
    deployTarget: "aws",
    serviceCount: 1,
    access: { host: "demo.cloudfront.net", kind: "provider" },
    options: { workloadType: "static", hasBuild: false, hasServer: false },
  });
  const topology = await (
    await app.request(target + "/topology/delivery", { headers: auth })
  ).json();
  expect(topology.nodes.map((n: any) => n.name)).toEqual([
    "demo.cloudfront.net",
    "origin.demo.test",
    "apps",
    "demo.test",
  ]);
  expect(topology.routes).toHaveLength(1);
  const link = { projectId, identity: row!.providerImport!.identity };
  expect((await send("refresh", link)).status).toBe(200);
  eks.mockResolvedValue({ clusters: [] } as never);
  expect((await send("refresh", link)).status).toBe(409);
  expect((await repos.project.findById(projectId))?.providerImport?.related).toHaveLength(2);
  expect((await send("unlink", link)).status).toBe(200);
  expect(
    cloudfront.mock.calls.every(([cmd]) =>
      ["ListDistributionsCommand", "GetDistributionCommand"].includes(cmd.constructor.name),
    ),
  ).toBe(true);
});
