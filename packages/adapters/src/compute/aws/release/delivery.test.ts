import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { awsReleaseDelivery } from "./delivery";

const options = {
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/openship",
  externalId: "external",
};
const release = { project: "proj", kind: "node" as const, url: "https://fixture.cloudfront.net" };
const endpoint = "app.example.aws";
afterEach(() => vi.restoreAllMocks());

function fixture({
  staticSite = false,
  assetPath = "",
  owner = "proj",
  domain = "fixture.cloudfront.net",
} = {}) {
  const tags: Record<string, string> = { "openship:project": owner };
  let authType = "ApplicationManaged";
  const config = {
    Enabled: true,
    DefaultCacheBehavior: { TargetOriginId: staticSite ? "bucket" : "app" },
    Origins: {
      Items: [
        { Id: "app", DomainName: endpoint },
        { Id: "bucket", DomainName: "assets.s3.amazonaws.com", S3OriginConfig: {} },
      ],
    },
    CacheBehaviors: {
      Items: assetPath ? [{ TargetOriginId: "bucket", PathPattern: assetPath }] : [],
    },
    Aliases: { Items: ["app.example.org"] },
  };
  const stacks = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === "DescribeStacksCommand")
        return {
          Stacks: [
            {
              StackId: "stack",
              Tags: [{ Key: "openship:project", Value: owner }],
              Outputs: [{ OutputKey: "Domain", OutputValue: domain }],
            },
          ],
        };
      return {
        StackResourceDetail: {
          ResourceType: "AWS::CloudFront::Distribution",
          PhysicalResourceId: "E1",
        },
      };
    });
  const edge = vi.spyOn(CloudFrontClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "GetDistributionCommand")
      return {
        ETag: "revision",
        Distribution: { DomainName: domain, Status: "Deployed", DistributionConfig: config },
      };
    expect(cmd.input).toEqual({
      Id: "E1",
      IfMatch: "revision",
      DistributionConfig: { ...config, Enabled: !config.Enabled },
    });
    config.Enabled = cmd.input.DistributionConfig.Enabled;
    return {};
  });
  const lambda = vi
    .spyOn(LambdaWebClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      const input = cmd.input;
      switch (cmd.constructor.name) {
        case "GetWebFunctionCommand":
          return { functionArn: "function" };
        case "ListTagsCommand":
          return { tags: { ...tags } };
        case "TagResourceCommand":
          Object.assign(tags, input.tags);
          return {};
        case "UntagResourceCommand":
          for (const key of input.tagKeys) delete tags[key];
          return {};
        case "GetWebFunctionEndpointCommand":
          if (input.endpointName !== "live")
            throw Object.assign(new Error(), { name: "ResourceNotFoundException" });
          return { state: "Active", updateStatus: "Successful", domainName: endpoint, authType };
        case "UpdateWebFunctionEndpointCommand":
          expect(Object.keys(input).sort()).toEqual(["authType", "endpointName", "functionName"]);
          authType = input.authType;
          return {};
        default:
          throw new Error(cmd.constructor.name);
      }
    });
  return {
    adapter: awsReleaseDelivery(options),
    tags,
    stacks,
    edge,
    lambda,
    config,
    getAuth: () => authType,
    restrict: () => {
      authType = "IamAuth";
    },
  };
}

it.each([["static", ""] as const, ["node", ""] as const, ["node", "/_next/static/*"] as const])(
  "draws observed %s routes (%s), including only routed origins",
  async (kind, assetPath) => {
    const { adapter, lambda } = fixture({ staticSite: kind === "static", assetPath });
    const { topology, aliases } = await adapter.inspect({ ...release, kind });
    expect(aliases).toEqual(["app.example.org"]);
    expect(topology.nodes.map((n) => n.service)).toEqual(
      kind === "static"
        ? ["cloudfront", "s3"]
        : assetPath
          ? ["cloudfront", "lambda", "s3"]
          : ["cloudfront", "lambda"],
    );
    expect(topology.routes.map((r) => r.label)).toEqual(
      assetPath ? ["Default route", assetPath] : ["Default route"],
    );
    if (kind === "static") expect(lambda).not.toHaveBeenCalled();
  },
);

it("recovers an interrupted pause and restores just the managed endpoint and distribution", async () => {
  const f = fixture();
  const normal = f.edge.getMockImplementation()!;
  f.edge.mockImplementationOnce(normal).mockRejectedValueOnce(new Error("ETag changed"));
  await expect(f.adapter.setEnabled(release, false)).rejects.toThrow("ETag changed");
  expect(f.getAuth()).toBe("IamAuth");
  expect(f.config.Enabled).toBe(true);
  await f.adapter.setEnabled(release, false);
  await f.adapter.setEnabled(release, false);
  expect(f.config.Enabled).toBe(false);
  expect(
    (await f.adapter.inspect(release)).topology.nodes.every((n) => n.state === "disabled"),
  ).toBe(true);
  await f.adapter.setEnabled(release, true);
  expect(f.config.Enabled).toBe(true);
  expect(f.getAuth()).toBe("ApplicationManaged");
  expect(f.tags).toEqual({ "openship:project": "proj" });
});

it("controls a directly published Lambda endpoint without creating a distribution", async () => {
  const f = fixture();
  const legacy = { ...release, url: "https://" + endpoint };
  expect((await f.adapter.inspect(legacy)).topology.nodes.map((n) => n.service)).toEqual([
    "lambda",
  ]);
  await f.adapter.setEnabled(legacy, false);
  await f.adapter.setEnabled(legacy, true);
  expect(f.stacks).not.toHaveBeenCalled();
  expect(f.edge).not.toHaveBeenCalled();
  await expect(
    f.adapter.setEnabled({ ...legacy, url: "https://wrong.example.com" }, false),
  ).rejects.toThrow("match");
});

it("does not reopen an endpoint restricted outside OpenShip", async () => {
  const f = fixture();
  f.restrict();
  await f.adapter.setEnabled(release, false);
  await expect(f.adapter.setEnabled(release, true)).rejects.toThrow("own access restriction");
  expect(f.config.Enabled).toBe(false);
  expect(f.getAuth()).toBe("IamAuth");
});

it("rejects a foreign stack or mismatching public URL before any change", async () => {
  const f = fixture({ owner: "somebody-else" });
  await expect(f.adapter.setEnabled(release, false)).rejects.toThrow();
  expect(f.edge).not.toHaveBeenCalled();
  expect(f.lambda).not.toHaveBeenCalled();
});
