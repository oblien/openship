import { afterEach, expect, it, vi } from "vitest";
import { EC2Client } from "@aws-sdk/client-ec2";
import type { AwsComposeService } from "@repo/core";
import {
  assertFoundationUpdate,
  composeAvailabilityZones,
  composeWorkloads,
  credentialKey,
  endpointKey,
  foundationTemplate,
  replicasKey,
  scheduleKey,
  serviceKey,
  servicesTemplate,
  siteTemplate,
  taskKey,
} from "./infra";
import { id, volumeKey, type Template } from "./infra-shared";

const make = (name: string, settings: Partial<AwsComposeService> = {}): AwsComposeService => ({
  name,
  target: "fargate",
  cpu: 256,
  memory: 512,
  replicas: 1,
  storageGiB: 20,
  volumes: [],
  ports: [],
  dependsOn: [],
  secretKeys: [],
  rebuild: true,
  image: "alpine:3",
  ...settings,
});
const root = make("web", { port: 80, path: "/", dependsOn: ["web-api", "db"] });
const uploads = { name: "uploads", path: "/uploads", readOnly: false };
const api = make("web-api", { port: 80, path: "/api", healthPath: "/health", volumes: [uploads] });
const db = make("db", { target: "postgres", username: "alice", database: "app", storageGiB: 32 });
const foundation = (services: AwsComposeService[]) =>
  foundationTemplate("demo", { services }, "pl-demo");
const resources = (stack: Template, type: string) =>
  Object.values(stack.Resources).filter((r) => r.Type === type);
const outputs = (stack: Template) =>
  Object.fromEntries(Object.entries(stack.Outputs).map(([k, v]) => [k, String(v.Value)]));
const previous = {
  ...outputs(foundation([root, api, db])),
  TaskSecurityGroup: "sg-tasks",
  AlbSecurityGroup: "sg-origin",
  ClusterArn: "arn:cluster",
  AlbArn: "arn:alb",
  AlbDnsName: "alb.example",
  SubnetA: "subnet-a",
  SubnetB: "subnet-b",
  FileSystem: "fs-1",
  [volumeKey("uploads")]: "fsap-1",
};
const services = (list: AwsComposeService[]) =>
  servicesTemplate("demo", { services: list }, previous, {}, {}, "release");
afterEach(() => vi.restoreAllMocks());

it("keeps selected AZs across updates and skips AZs unsupported by CloudFront", async () => {
  const ec2 = new EC2Client({ region: "us-east-1" });
  const send = vi.spyOn(ec2, "send").mockImplementation(async () => ({
    AvailabilityZones: [
      { ZoneId: "use1-az3", ZoneName: "us-east-1a" },
      { ZoneId: "use1-az2", ZoneName: "us-east-1c" },
      { ZoneId: "use1-az1", ZoneName: "us-east-1b" },
    ],
  }));
  const signal = new AbortController().signal;
  const zones = await composeAvailabilityZones(ec2, {}, signal);
  expect(zones).toEqual(["us-east-1b", "us-east-1c"]);
  const built = foundationTemplate("demo", { services: [root] }, "pl-id", zones);
  expect(await composeAvailabilityZones(ec2, outputs(built), signal)).toEqual(zones);
  expect(send).toHaveBeenCalledTimes(1);
  expect(built.Resources.PrivateB.Properties.AvailabilityZone).toBe(zones[1]);
  expect(built.Resources.PublicA.Properties.AvailabilityZone).toBe(zones[0]);
  ec2.destroy();
});

it("accepts traffic only at a CloudFront VPC origin and omits the entire edge for private stacks", () => {
  const { Resources } = foundation([root]);
  expect(Resources.Origin.Properties).toMatchObject({
    Scheme: "internal",
    Subnets: [{ Ref: "PrivateA" }, { Ref: "PrivateB" }],
  });
  expect(Resources.OriginGroup.Properties.SecurityGroupIngress).toEqual([
    { IpProtocol: "tcp", FromPort: 80, ToPort: 80, SourcePrefixListId: "pl-demo" },
  ]);
  expect(Resources.PeerTraffic.Properties.SourceSecurityGroupId).toEqual({ Ref: "Tasks" });
  expect(Resources.Tasks.Properties.SecurityGroupIngress).toBeUndefined();
  expect(Resources.Dhcp.Properties.DomainName).toBe(Resources.Discovery.Properties.Name);
  const site = siteTemplate("demo", previous);
  expect(site.Resources.Origin.Properties.VpcOriginEndpointConfig.Arn).toBe("arn:alb");
  expect(site.Resources.Distribution.Properties.DistributionConfig).toMatchObject({
    DefaultCacheBehavior: { ViewerProtocolPolicy: "redirect-to-https" },
    Origins: [
      {
        DomainName: "alb.example",
        VpcOriginConfig: { VpcOriginId: { "Fn::GetAtt": ["Origin", "Id"] } },
      },
    ],
  });
  expect(site.Outputs.DistributionId.Value).toEqual({ Ref: "Distribution" });
  expect(foundation([make("worker")]).Resources.Origin).toBeUndefined();
  expect(() => siteTemplate("demo", {})).toThrow("AlbArn");
  expect(() =>
    assertFoundationUpdate(previous, foundation([api, db].map((s) => ({ ...s, path: undefined })))),
  ).toThrow("CloudFront");
});

it("edits public ports in place and retires the origin separately from persistent resources", () => {
  const moved = { ...api, path: "/new", port: 8080 };
  const routes = servicesTemplate("demo", { services: [root, moved, db] }, previous, {}, {}, "rev");
  expect(routes.Resources[serviceKey(moved.name)].Properties.LoadBalancers).toMatchObject([{ ContainerPort: 8080 }]);
  expect(routes.Resources.Route1.Properties.Conditions).toEqual([{ Field: "path-pattern", Values: ["/new", "/new/*"] }]);
  const services = [root, moved, db].map(service => ({ ...service, path: undefined, port: undefined }));
  const transition = foundationTemplate("demo", { services }, "pl-demo", undefined, true);
  expect(() => assertFoundationUpdate(previous, transition)).not.toThrow();
  expect(transition.Resources.Origin).toBeDefined();
  const privateTasks = servicesTemplate("demo", { services }, previous, {}, {}, "rev");
  expect(privateTasks.Resources[serviceKey("web")].Properties.LoadBalancers).toEqual([]);
  expect(privateTasks.Resources.Route1).toBeUndefined();
  expect(() => assertFoundationUpdate(previous, foundation(services), true)).not.toThrow();
  expect(() => assertFoundationUpdate(previous, foundation([services[0]]), true)).toThrow(/EFS|database/);
});

it("creates private encrypted managed stores with generated passwords, snapshots and DNS aliases", () => {
  const plan = foundation([
    db,
    make("legacy", { target: "mysql", databaseMode: "aurora" }),
    make("cache", { target: "valkey" }),
    make("external", { target: "existing", endpoint: "data.example.net" }),
  ]);
  const postgres = plan.Resources["Store" + id("db")];
  expect(postgres).toMatchObject({
    DeletionPolicy: "Snapshot",
    UpdateReplacePolicy: "Snapshot",
    Properties: {
      Engine: "postgres",
      StorageEncrypted: true,
      PubliclyAccessible: false,
      AllocatedStorage: "32",
      BackupRetentionPeriod: 7,
      MasterUsername: "alice",
      MasterUserPassword: { "Fn::Sub": expect.stringContaining(credentialKey("db")) },
    },
  });
  expect(plan.Resources["Store" + id("legacy")].Properties).toMatchObject({
    Engine: "aurora-mysql",
    ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 2 },
  });
  expect(plan.Resources["Writer" + id("legacy")].Properties.DBInstanceClass).toBe("db.serverless");
  expect(plan.Resources["Store" + id("cache")].Properties).toMatchObject({
    Engine: "valkey",
    NumCacheClusters: 1,
    AutomaticFailoverEnabled: false,
    AtRestEncryptionEnabled: true,
    TransitEncryptionEnabled: true,
    AuthToken: { "Fn::Sub": expect.stringContaining(credentialKey("cache")) },
  });
  expect(plan.Outputs[credentialKey("external")]).toBeUndefined();
  expect(plan.Outputs[endpointKey("external")].Value).toBe("data.example.net");
  expect(resources(plan, "AWS::ServiceDiscovery::Instance")).toHaveLength(4);
  expect(resources(plan, "AWS::SecretsManager::Secret")).toHaveLength(3);
  expect(JSON.stringify(plan.Outputs)).not.toContain("password");
  expect(plan.Resources.PostgresGroup.Properties.SecurityGroupIngress).toMatchObject([
    { SourceSecurityGroupId: { Ref: "Tasks" }, FromPort: 5432, ToPort: 5432 },
  ]);
});

it("preserves managed service identity and allows storage growth but refuses data loss", () => {
  expect(() =>
    assertFoundationUpdate(previous, foundation([{ ...db, storageGiB: 64 }, api, root])),
  ).not.toThrow();
  expect(() => assertFoundationUpdate(previous, foundation([api, root]))).toThrow(
    "managed database",
  );
  expect(() => assertFoundationUpdate(previous, foundation([db, root]))).toThrow("volume");
  expect(() =>
    assertFoundationUpdate(previous, foundation([{ ...db, storageGiB: 21 }, api, root])),
  ).toThrow("reduced");
  expect(() =>
    assertFoundationUpdate(previous, foundation([{ ...db, database: "different" }, api, root])),
  ).toThrow("replace");
  expect(() =>
    assertFoundationUpdate(previous, foundation([{ ...db, databaseMode: "aurora" }, api, root])),
  ).toThrow("replace");
});

it("routes longest path first with distinct IDs, shared ingress rules and ordered ECS services", () => {
  const plan = services([
    root,
    api,
    db,
    make("web_api"),
    make("status", { path: "/api/status", port: 80 }),
  ]);
  expect(plan.Resources.Route1.Properties.Conditions).toMatchObject([
    { Values: ["/api/status", "/api/status/*"] },
  ]);
  expect(plan.Resources.Route2.Properties.Conditions).toMatchObject([
    { Values: ["/api", "/api/*"] },
  ]);
  expect(plan.Resources.Route3.Properties.Conditions).toMatchObject([{ Values: ["/*"] }]);
  expect(resources(plan, "AWS::EC2::SecurityGroupIngress")).toHaveLength(1);
  expect(plan.Resources.AllowPort80.Properties.SourceSecurityGroupId).toBe("sg-origin");
  expect(plan.Resources[serviceKey("web")].DependsOn).toEqual([
    serviceKey("web-api"),
    "Route3",
    "AllowPort80",
  ]);
  expect(plan.Resources[serviceKey("web_api")].Properties.LoadBalancers).toEqual([]);
  expect(plan.Resources[serviceKey("web-api")].Properties).toMatchObject({
    DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: true } },
    NetworkConfiguration: {
      AwsvpcConfiguration: { SecurityGroups: ["sg-tasks"], Subnets: ["subnet-a", "subnet-b"] },
    },
    LoadBalancers: [{ ContainerPort: 80 }],
  });
  expect(plan.Resources["Target" + id(api.name)].Properties.Matcher).toEqual({
    HttpCode: "200-399",
  });
});

it("pins env keys and limits the task's access to the named EFS access point", () => {
  expect(foundation([api]).Resources.Files).toMatchObject({
    DeletionPolicy: "RetainExceptOnCreate",
    UpdateReplacePolicy: "Retain",
  });
  const image = "demo-images@sha256:" + "a".repeat(64);
  const secret = "arn:aws:secretsmanager:us-east-1:123456789012:secret:worker";
  const worker = make("worker", {
    replicas: 3,
    revision: "previous",
    secretKeys: ["TOKEN"],
    secretVersion: "b".repeat(64),
    buildArgs: { TOKEN: "build-only-value" },
    volumes: [
      { ...uploads, readOnly: true },
      { ...uploads, readOnly: true, path: "/assets" },
    ],
    command: ["serve", "--no-daemon"],
    entrypoint: ["/entry"],
    healthCheck: ["CMD", "test"],
  });
  const plan = servicesTemplate(
    "demo",
    { services: [worker, api] },
    previous,
    { worker: image },
    { worker: secret },
    "release",
  );
  const task = plan.Resources[taskKey("worker")];
  expect(task.Properties).toMatchObject({
    Cpu: "256",
    Memory: "512",
    RequiresCompatibilities: ["FARGATE"],
    NetworkMode: "awsvpc",
    Volumes: [
      {
        EFSVolumeConfiguration: {
          FilesystemId: "fs-1",
          TransitEncryption: "ENABLED",
          AuthorizationConfig: { IAM: "ENABLED", AccessPointId: "fsap-1" },
        },
      },
    ],
    ContainerDefinitions: [
      {
        Image: image,
        Secrets: [{ Name: "TOKEN", ValueFrom: secret + ":TOKEN::" + worker.secretVersion }],
        DockerLabels: { "openship.revision": "previous" },
        LogConfiguration: { Options: { "awslogs-stream-prefix": "previous/worker" } },
        MountPoints: [{ ReadOnly: true }, { ContainerPath: "/assets" }],
        EntryPoint: ["/entry"],
        Command: ["serve", "--no-daemon"],
        HealthCheck: { Command: ["CMD", "test"] },
      },
    ],
  });
  expect(plan.Outputs["Revision" + id("worker")].Value).toBe("previous");
  expect(plan.Outputs["Revision" + id(api.name)].Value).toBe("release");
  const fileRole = JSON.stringify(plan.Resources["FileRole" + id("worker")]);
  expect(fileRole).toContain("fsap-1");
  expect(fileRole).not.toContain("ClientWrite");
  expect(fileRole).not.toContain("secretsmanager");
  expect(JSON.stringify(plan.Resources["Execution" + id("web-api")])).not.toContain(secret);
  expect(JSON.stringify(plan)).not.toContain("build-only-value");
  expect(() => services([worker])).toThrow("secret binding");
  expect(() => services([{ ...worker, command: ["{{resolve:ssm:unexpected}}"] }])).toThrow(
    "dynamic references",
  );
});

it("splits migrations from running services and scopes each schedule to its own task and roles", () => {
  const cron = make("cron", { target: "schedule", schedule: "rate(1 hour)" });
  const plan = { services: [root, cron, make("migration", { target: "job" })] };
  const release = services(plan.services);
  const jobs = servicesTemplate("demo", plan, previous, {}, {}, "rev", "jobs");
  expect(resources(jobs, "AWS::ECS::TaskDefinition")).toHaveLength(1);
  expect(jobs.Outputs[taskKey("migration")]).toBeDefined();
  expect(release.Outputs[taskKey("migration")]).toBeUndefined();
  expect(release.Resources[scheduleKey("cron")].Properties).toMatchObject({
    ScheduleExpression: "rate(1 hour)",
    Target: {
      Arn: "arn:cluster",
      EcsParameters: {
        LaunchType: "FARGATE",
        TaskDefinitionArn: { Ref: taskKey("cron") },
        TaskCount: 1,
      },
    },
  });
  const scheduler = JSON.stringify(release.Resources["Scheduler" + id("cron")]);
  expect(scheduler).toContain("iam:PassRole");
  expect(scheduler).toContain(taskKey("cron"));
  expect(scheduler).not.toContain(taskKey("web"));
  const live = {
    [serviceKey("web")]: "arn:web",
    [replicasKey("web")]: "3",
    [scheduleKey("cron")]: "schedule",
  };
  expect(composeWorkloads(live)).toEqual({
    services: [{ arn: "arn:web", replicas: 3 }],
    schedules: ["schedule"],
  });
});

it("routes dedicated domains to one ECS target before shared paths and the default", () => {
  const dedicated = make("admin", {
    path: "/",
    hostnames: ["Admin.example.com", "console.example.com"],
    port: 9000,
  });
  const stack = services([root, api, db, dedicated]);
  const { Resources: r } = stack;
  expect(r.Route1.Properties.Conditions).toEqual([
    { Field: "host-header", Values: ["admin.example.com"] },
    { Field: "path-pattern", Values: ["/*"] },
  ]);
  expect(r.Route2.Properties.Conditions).toEqual([
    { Field: "host-header", Values: ["console.example.com"] },
    { Field: "path-pattern", Values: ["/*"] },
  ]);
  expect(r.Route2.Properties.Actions).toEqual(r.Route1.Properties.Actions);
  expect(r.Route3.Properties.Conditions).toEqual([
    { Field: "path-pattern", Values: ["/api", "/api/*"] },
  ]);
  expect(r.Route4.Properties.Conditions).toEqual([{ Field: "path-pattern", Values: ["/*"] }]);
  expect(r[serviceKey("admin")].DependsOn).toEqual(["Route1", "Route2", "AllowPort9000"]);
  expect(resources(stack, "AWS::ElasticLoadBalancingV2::TargetGroup")).toHaveLength(3);
  expect(JSON.parse(outputs(stack)["Node" + id("admin")]).hostnames).toEqual(dedicated.hostnames);
});
