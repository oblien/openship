import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { EC2Client } from "@aws-sdk/client-ec2";
import type { AwsComposeService } from "@repo/core";
import { foundationTemplate, servicesTemplate, taskKey, serviceKey } from "./infra";
import { setServiceRoutes } from "./infra-services";
import { type Template, id } from "./infra-shared";
import { updateComposeRoutes } from "./reroute";
import { awsReleaseName } from "../aws-release/remove";
import * as stacks from "../aws-release/stacks";
import * as initial from "../aws-release/initial-site";

const app = (name: string, settings: Partial<AwsComposeService> = {}): AwsComposeService => ({
  name,
  target: "fargate",
  cpu: 256,
  memory: 512,
  replicas: 1,
  storageGiB: 20,
  volumes: [],
  ports: [3000],
  dependsOn: [],
  secretKeys: [],
  rebuild: false,
  image: "repo/" + name + "@sha256:1234",
  ...settings,
});
const options = {
  administratorAccess: true,
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/test",
  externalId: "workspace",
};
const project = "project";
const release = {
  project,
  resource: "cluster",
  revision: "current",
  url: "https://demo.cloudfront.net",
};
const name = awsReleaseName(options, project);
const web = { name: "web", path: "/", port: 3000 };
const api = { name: "api", path: "/api", port: 3000 };
const foundation = {
  ClusterArn: "cluster",
  SubnetA: "a",
  SubnetB: "b",
  VpcId: "vpc",
  TaskSecurityGroup: "tasks",
  LogGroup: "log",
  NamespaceId: "ns",
  AlbArn: "alb",
  AlbDnsName: "my-alb.example",
  AlbSecurityGroup: "sg",
  ListenerArn: "listener",
};
const build = (isPublic = true) => {
  const services = [
    app("web", {
      ...(isPublic && web),
      dependsOn: ["api"],
      secretKeys: ["DATABASE_URL"],
      secretVersion: "pinned",
    }),
    app("api", { ...(isPublic && api), revision: "prior" }),
    app("worker"),
    app("nightly", { target: "schedule", schedule: "rate(1 hour)" }),
    app("migrate", { target: "job" }),
  ];
  return servicesTemplate(name, { services }, foundation, {}, { web: "secret" }, "current");
};
afterEach(() => vi.restoreAllMocks());

it("only changes the listener condition and topology for a path edit", () => {
  const original = build();
  const result = setServiceRoutes(structuredClone(original), foundation, [
    web,
    { ...api, path: "/v2" },
  ]);
  const changed = Object.keys(result.Resources).filter(
    (key) => JSON.stringify(result.Resources[key]) !== JSON.stringify(original.Resources[key]),
  );
  expect(changed).toEqual(["Route1"]);
  expect(result.Resources.Route1.Properties.Conditions).toEqual([
    { Field: "path-pattern", Values: ["/v2", "/v2/*"] },
  ]);
  expect(result.Outputs["Revision" + id("api")]).toEqual({ Value: "prior" });
  expect(JSON.parse(String(result.Outputs["Node" + id("api")].Value))).toMatchObject({
    path: "/v2",
  });
});

it("changes only the requested port and keeps dependencies, secrets and schedules intact", () => {
  const original = build();
  const result = setServiceRoutes(structuredClone(original), foundation, [
    web,
    { ...api, port: 4000, healthPath: "/health", hostnames: ["api.example.com"] },
  ]);
  expect(result.Resources[taskKey("web")]).toEqual(original.Resources[taskKey("web")]);
  expect(result.Resources[taskKey("worker")]).toEqual(original.Resources[taskKey("worker")]);
  expect(result.Resources[serviceKey("web")].DependsOn).toContain(serviceKey("api"));
  expect(result.Resources[taskKey("api")].Properties.ContainerDefinitions).toMatchObject([
    { PortMappings: [{ ContainerPort: 3000 }, { ContainerPort: 4000 }] },
  ]);
  expect(result.Resources["Target" + id("api")].Properties.HealthCheckPath).toBe("/health");
  expect(result.Resources.Route1.Properties.Conditions).toContainEqual({
    Field: "host-header",
    Values: ["api.example.com"],
  });
  expect(result.Resources.AllowPort3000).toBeDefined();
  const withdrawn = setServiceRoutes(result, foundation, []);
  expect(withdrawn.Resources[serviceKey("web")].DependsOn).toEqual([serviceKey("api")]);
  expect(withdrawn.Resources[serviceKey("web")].Properties.LoadBalancers).toEqual([]);
  expect(
    Object.keys(withdrawn.Resources).filter((k) => /^(Target|AllowPort|Route)/.test(k)),
  ).toEqual([]);
  expect(() => setServiceRoutes(build(), foundation, [{ ...web, name: "migrate" }])).toThrow(
    /running/,
  );
});

function simulate(isPublic: boolean, foreign = false) {
  const events: string[] = [];
  const data = foundationTemplate(name, { services: [app("web", isPublic ? web : {})] }, "prefix");
  const original = build(isPublic);
  const templates: Record<string, Template> = {};
  const { AlbArn, AlbDnsName, AlbSecurityGroup, ListenerArn, ...base } = foundation;
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (command) => {
    const { StackName } = command.input as { StackName: string };
    const suffix = StackName.slice(name.length);
    expect(["-services", "-site", "-data"]).toContain(suffix);
    if (command.constructor.name === "GetTemplateCommand")
      return {
        TemplateBody: JSON.stringify(templates[suffix] ?? (suffix === "-data" ? data : original)),
      };
    if (command.constructor.name === "DeleteStackCommand") {
      events.push("delete site");
      return {};
    }
    expect(command.constructor.name).toBe("DescribeStacksCommand");
    if (!isPublic && suffix === "-site")
      throw Object.assign(new Error("does not exist"), { name: "ValidationError" });
    const values =
      suffix === "-data"
        ? isPublic || !!templates["-data"]?.Outputs.AlbArn
          ? foundation
          : base
        : suffix === "-site"
          ? { Domain: "demo.cloudfront.net", DistributionId: "cf" }
          : { Revision: "current" };
    return {
      Stacks: [
        {
          StackId: StackName,
          StackStatus:
            suffix === "-site" && events.includes("delete site")
              ? "DELETE_COMPLETE"
              : "UPDATE_COMPLETE",
          Tags: [{ Key: "openship:project", Value: foreign ? "other" : project }],
          Outputs: Object.entries(values).map(([OutputKey, OutputValue]) => ({
            OutputKey,
            OutputValue,
          })),
        },
      ],
    };
  });
  vi.spyOn(CloudFrontClient.prototype, "send").mockImplementation(async () => ({
    Distribution: {
      Status: "Deployed",
      DomainName: "demo.cloudfront.net",
      DistributionConfig: {
        Origins: {
          Items: [
            { DomainName: foundation.AlbDnsName, VpcOriginConfig: { VpcOriginId: "origin" } },
          ],
        },
        Aliases: { Items: ["api.example.com"] },
      },
    },
    ETag: "edge",
  }));
  vi.spyOn(EC2Client.prototype, "send").mockImplementation(async () => ({
    PrefixLists: [{ OwnerId: "AWS", PrefixListId: "prefix" }],
  }));
  vi.spyOn(stacks, "ensureStack").mockImplementation(
    async (_, stack, owner, input, _signal, opts) => {
      expect(owner).toBe(project);
      expect(opts?.requireExisting).toBe(true);
      events.push(stack.slice(name.length));
      templates[stack.slice(name.length)] = input as Template;
      return foundation;
    },
  );
  vi.spyOn(initial, "publishSiteStack").mockImplementation(async () => {
    events.push("publish site");
    return { Domain: "new.cloudfront.net" };
  });
  const change = {
    progress: vi.fn(),
    releaseDns: vi.fn(async () => {
      events.push("dns");
    }),
    distributionRevision: "edge",
  };
  return { change, events, templates };
}

it("updates existing routes without touching the network or CloudFront distribution", async () => {
  const { events, change } = simulate(true);
  await expect(
    updateComposeRoutes(options, release, {
      ...change,
      routes: [web, { ...api, hostnames: ["api.example.com"] }],
    }),
  ).resolves.toEqual({ url: release.url });
  expect(events).toEqual(["-services"]);
});
it("publishes a private stack and tears down the last route in dependency order", async () => {
  const add = simulate(false);
  await expect(
    updateComposeRoutes(options, { ...release, url: "" }, { ...add.change, routes: [web] }),
  ).resolves.toEqual({ url: "https://new.cloudfront.net" });
  expect(add.events).toEqual(["-data", "-services", "publish site"]);
  expect(add.templates["-data"].Resources.Origin).toBeDefined();
  vi.restoreAllMocks();
  const remove = simulate(true);
  await expect(
    updateComposeRoutes(options, release, { ...remove.change, routes: [] }),
  ).resolves.toEqual({ url: "" });
  expect(remove.events).toEqual(["-services", "dns", "delete site", "-data"]);
  expect(remove.change.releaseDns).toHaveBeenCalledWith("demo.cloudfront.net", ["api.example.com"]);
  expect(remove.templates["-data"].Resources.Origin).toBeUndefined();
});
it("refuses stale releases, unconnected domains, changed aliases and foreign stacks before making changes", async () => {
  const { events, change } = simulate(true);
  await expect(
    updateComposeRoutes(options, { ...release, revision: "old" }, { ...change, routes: [web] }),
  ).rejects.toThrow(/active release/);
  await expect(
    updateComposeRoutes(options, release, {
      ...change,
      routes: [web, { ...api, hostnames: ["other.example.com"] }],
    }),
  ).rejects.toThrow(/Connect the domain/);
  await expect(
    updateComposeRoutes(options, release, { ...change, distributionRevision: "old", routes: [] }),
  ).rejects.toThrow(/domains changed/);
  expect(events).toEqual([]);
  vi.restoreAllMocks();
  const foreign = simulate(true, true);
  await expect(updateComposeRoutes(options, release, { ...change, routes: [web] })).rejects.toThrow(
    /ownership/,
  );
  expect(foreign.events).toEqual([]);
});

it("restores the private templates when the first HTTPS address fails to provision", async () => {
  const { change, templates, events } = simulate(false);
  vi.mocked(initial.publishSiteStack).mockRejectedValueOnce(new Error("CloudFront unavailable"));
  await expect(
    updateComposeRoutes(options, { ...release, url: "" }, { ...change, routes: [web] }),
  ).rejects.toThrow("CloudFront unavailable");
  expect(events).toEqual(["-data", "-services", "-services", "-data"]);
  expect(templates["-services"]).toEqual(build(false));
  expect(templates["-data"].Resources.Origin).toBeUndefined();
});

it("produces the same service routes on first deployment and when publishing later", () => {
  const published = setServiceRoutes(build(false), foundation, [api, web]);
  expect(published).toEqual(build(true));
  expect(setServiceRoutes(published, foundation, [])).toEqual(build(false));
});

it("only disables the included address behind an active custom domain and preserves it through route edits and releases", async () => {
  const { events, change, templates } = simulate(true);
  const update = { ...change, routes: [web], defaultAddressEnabled: false };
  await expect(updateComposeRoutes(options, release, update)).rejects.toThrow(/shared custom domain/);
  await expect(updateComposeRoutes(options, release, { ...update, sharedPrimary: "other.com" })).rejects.toThrow(/shared custom domain/);
  await expect(updateComposeRoutes(options, release, { ...update, distributionRevision: "stale" })).rejects.toThrow(/matches/);
  expect(events).toEqual([]);
  await updateComposeRoutes(options, release, { ...update, sharedPrimary: "api.example.com" });
  expect(events).toEqual(["-services"]);
  const disabled = templates["-services"];
  const redeploy = servicesTemplate(name, { services: [app("web", web)] }, foundation, {}, {}, "next", "services", true);
  for (const template of [disabled, setServiceRoutes(structuredClone(disabled), foundation, [web, api]), redeploy]) {
    expect(template.Outputs.DefaultAddressDisabled.Value).toBe("true");
    expect(template.Resources.Route1.Properties).toMatchObject({
      Priority: 1, Conditions: [{ Field: "host-header", Values: ["*.cloudfront.net"] }],
      Actions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "403" } }],
    });
    expect(template.Resources.Route2.Properties.Priority).toBe(2);
  }
  expect(setServiceRoutes(disabled, foundation, [web], false).Outputs.DefaultAddressDisabled).toBeUndefined();
  expect(disabled.Resources.Route1.Properties.Actions).toMatchObject([{ Type: "forward" }]);
});
