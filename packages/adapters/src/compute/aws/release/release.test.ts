import { afterEach, expect, it, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { ACMClient } from "@aws-sdk/client-acm";
import { STSClient } from "@aws-sdk/client-sts";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontKeyValueStoreClient } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { CodeBuildClient } from "@aws-sdk/client-codebuild";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { S3Client } from "@aws-sdk/client-s3";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { awsManagedReleases, type AwsReleaseRequest } from "./index";
import { projectBuilderTemplate, releaseVariable } from "./project-builder";
import { awsReleaseName } from "./remove";
import { staticTemplate } from "./templates";
import { deliverCheckout } from "./checkout";
import { releaseId } from "./build";

const projectBuilder = awsReleaseName({ externalId: "workspace", region: "us-east-1", roleArn: "test" }, "project") + "-builder";
const firstJob = projectBuilder + ":job-1";
afterEach(() => vi.restoreAllMocks());

function fixture(
  kind: "static" | "node",
  status = "SUCCEEDED",
  previousReceipt?: string,
  existing?: { rejectDelivery?: boolean; rejectCacheWrite?: boolean; rejectActivation?: boolean; missingEndpoint?: boolean },
  egress?: { projectId: string; arn: string },
) {
  const stacks = new Map<string, string>();
  const operationTokens = new Map<string, string>();
  if (previousReceipt) stacks.set("os-build-" + releaseId("release"), "");
  const operations: string[] = [];
  const calls: { name: string; input: Record<string, any> }[] = [];
  const claims = new Set<string>();
  const recipes = new Set<string>();
  const jobs = new Map<string, Record<string, any>>();
  const controller = new AbortController();
  const phases: string[] = [];
  const receipts = new Map<string, string>();
  if (previousReceipt) receipts.set("source/" + releaseId("release") + "/checkout.version", previousReceipt);
  let functionExists = !!existing;
  const endpoints = new Map<string, string | undefined>();
  if (existing && !existing.missingEndpoint) endpoints.set("live", "old");
  const revisions = new Map<string, string>();
  const connectors = new Map<string, string | undefined>();
  const siteOutputs = new Map<string, Record<string, { Value: string }>>();
  let cacheRelease: string | undefined;
  let cacheVersion = 1;
  let checkoutWrites = 0;
  let savedJob: string | undefined;
  const request: AwsReleaseRequest = {
    projectId: "project",
    deploymentId: "release",
    instructions: {
      kind,
      root: ".",
      output: kind === "static" ? "dist" : ".",
      install: "npm ci",
      build: "npm run build",
      entrypoint: "index.js",
    },
    checkout: vi.fn(async () => ({
      method: "archive" as const,
      url: "https://archive.example/commit",
    })),
    runtimeEnv: {},
    buildEnv: {},
    signal: controller.signal,
    progress: vi.fn(),
    onBuildTiming: vi.fn(async () => {}),
    onPhaseMeasured: vi.fn(),
    saveBuildId: async (id) => {
      savedJob = id;
    },
    publish: async (publish) => {
      operations.push("built");
      return publish();
    },
  };
  // Exercise the real SDK command constructors and the production orchestration. Only the network is replaced.
  async function send(command: { constructor: { name: string }; input: Record<string, any> }): Promise<Record<string, any>> {
    const name = command.constructor.name;
    const i = command.input;
    calls.push({ name, input: i });
    operations.push(name);
    switch (name) {
      case "AssumeRoleCommand":
        return {
          Credentials: {
            AccessKeyId: "fixture",
            SecretAccessKey: "fixture",
            SessionToken: "fixture",
          },
        };
      case "DescribeStacksCommand":
        if (!stacks.has(i.StackName))
          throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
        return {
          Stacks: [
            {
              StackId: i.StackName,
              StackName: i.StackName,
              StackStatus: "CREATE_COMPLETE",
              Tags: [{ Key: "openship:project", Value: "project" }],
              Outputs: Object.entries({
                Bucket: "bucket",
                Role: "role",
                Builder: i.StackName.endsWith("-builder") ? i.StackName : "builder",
                CheckoutBucket: "bucket",
                Domain: "test.cloudfront.net",
                DistributionId: "E123",
                LogGroup: "logs",
                StoreArn: "arn:aws:cloudfront::123456789012:key-value-store/test",
                Release: stacks.get(i.StackName),
                ...Object.fromEntries(
                  Object.entries(siteOutputs.get(i.StackName) ?? {})
                    .filter(([key]) => ["PageCacheRelease", "PageCacheStoreArn", "RetiredEndpoint", "StaticReleaseStoreArn", "DeliveryConfig"].includes(key))
                    .map(([key, output]) => [key, output.Value]),
                ),
              }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
            },
          ],
        };
      case "DescribeStackEventsCommand": {
        const [logical, type] = i.StackName.endsWith("-builder") ? ["Builder", "AWS::CodeBuild::Project"]
          : i.StackName.endsWith("-site") ? ["Distribution", "AWS::CloudFront::Distribution"] : ["Store", "AWS::S3::Bucket"];
        return { StackEvents: [{
          EventId: "created", ClientRequestToken: operationTokens.get(i.StackName),
          LogicalResourceId: logical, ResourceType: type,
          ResourceStatus: "CREATE_COMPLETE",
        }] };
      }
      case "DescribeStackResourceCommand":
        return {
          StackResourceDetail: {
            ResourceType: "AWS::CloudFront::Distribution",
            PhysicalResourceId: "E123",
          },
        };
      case "DescribeKeyValueStoreCommand": return { ETag: String(cacheVersion) };
      case "GetKeyCommand":
        if (!cacheRelease) throw Object.assign(new Error(), { name: "ResourceNotFoundException" });
        return { Value: cacheRelease };
      case "PutKeyCommand":
        expect(i.IfMatch).toBe(String(cacheVersion));
        if (existing?.rejectCacheWrite) throw new Error("Page cache write failed");
        cacheRelease = i.Value;
        cacheVersion++;
        return { ETag: String(cacheVersion) };
      case "GetDistributionCommand":
        return {
          ETag: "live",
          Distribution: {
            DomainName: "test.cloudfront.net",
            Status: "Deployed",
            DistributionConfig: {
              Aliases: { Quantity: 1, Items: ["site.example.com"] },
              ViewerCertificate: {
                ACMCertificateArn: "owned-arn",
                SSLSupportMethod: "sni-only",
                MinimumProtocolVersion: "TLSv1.2_2021",
              },
            },
          },
        };
      case "UpdateStackCommand":
      case "CreateStackCommand":
        if (existing?.rejectDelivery && i.StackName.endsWith("-site"))
          throw Object.assign(new Error("Distribution update failed"), { name: "AccessDenied" });
        siteOutputs.set(i.StackName, JSON.parse(i.TemplateBody).Outputs);
        operationTokens.set(i.StackName, i.ClientRequestToken);
        stacks.set(i.StackName, JSON.parse(i.TemplateBody).Outputs?.Release?.Value ?? "");
        return {};
      case "ListBuildsForProjectCommand":
        return { ids: [...jobs.keys()].reverse() };
      case "StartBuildCommand":
        {
          const id = projectBuilder + ":job-" + (jobs.size + 1);
          jobs.set(id, { id, projectName: i.projectName, environment: { environmentVariables: i.environmentVariablesOverride } });
          return { build: { id } };
        }
      case "BatchGetBuildsCommand":
        if (phases.length) {
          const currentPhase = phases.shift();
          return {
            builds: [
              {
                ...jobs.get(i.ids[0]),
                buildStatus: "IN_PROGRESS",
                currentPhase,
                phases:
                  currentPhase === "BUILD"
                    ? [
                        {
                          phaseType: "BUILD",
                          startTime: new Date(60000),
                          phaseStatus: "IN_PROGRESS",
                          durationInSeconds: 2,
                        },
                      ]
                    : [],
              },
            ],
          };
        }
        return {
          builds: [
            {
              ...jobs.get(i.ids[0]),
              phases: [
                { phaseType: "QUEUED", durationInSeconds: 2 },
                { phaseType: "PROVISIONING", startTime: new Date(3000), endTime: new Date(9600) },
                { phaseType: "BUILD", startTime: new Date(60000), endTime: new Date(66250) },
              ],
              exportedEnvironmentVariables: [{ name: "OPENSHIP_COMMAND_TIMES", value: "4200,700,900" }, { name: "OPENSHIP_CHECKOUT_MS", value: "37" }],
              buildStatus: status,
              logs: { groupName: "logs", streamName: "release/job" },
            },
          ],
        };
      case "GetLogEventsCommand":
        return i.nextToken
          ? { events: [] }
          : { events: [{ message: "[OpenShip] fixture build output" }], nextForwardToken: "end" };
      case "GetObjectCommand":
        if (i.Key.endsWith("/delivery.json")) {
          if (request.instructions.stack === "nextjs" || request.instructions.stack === "node")
            return {
              Body: {
                transformToString: async () =>
                  JSON.stringify({
                    base: "/shop",
                    ...(request.instructions.stack === "node" && { framework: "nextjs" }),
                  }),
              },
            };
          throw Object.assign(new Error(), { name: "NoSuchKey" });
        }
        if (!i.Key.endsWith("/checkout.version")) throw new Error("Unexpected source read");
        if (!receipts.has(i.Key)) throw Object.assign(new Error(), { name: "NoSuchKey" });
        return { Body: { transformToString: async () => receipts.get(i.Key) } };
      case "PutObjectCommand":
        if (i.Key.endsWith("/builder.zip")) recipes.add(i.Key);
        if (i.Key.endsWith("/build-start")) {
          if (claims.has(i.Key)) throw Object.assign(new Error(), { name: "PreconditionFailed" });
          claims.add(i.Key);
        }
        if (i.Key.endsWith("/checkout.json")) return { VersionId: "version-" + ++checkoutWrites };
        if (i.Key.endsWith("/checkout.version")) {
          expect(i.IfNoneMatch).toBe("*");
          if (receipts.has(i.Key)) throw Object.assign(new Error(), { name: "PreconditionFailed" });
          receipts.set(i.Key, i.Body);
        }
        return {};
      case "ListObjectsV2Command":
        return {
          Contents: [{ Key: i.Prefix + "index.html" }, { Key: i.Prefix + "assets/site.css" }],
        };
      case "CopyObjectCommand":
        return { VersionId: "version" };
      case "ListTagsCommand":
        return { tags: { "openship:project": "project" } };
      case "ListWebFunctionRevisionsCommand":
        return {
          revisions: Array.from(revisions, ([description, revisionId]) => ({
            description,
            revisionId,
          })),
        };
      case "CreateWebFunctionRevisionCommand":
        revisions.set(i.description, i.description);
        connectors.set(i.description, i.serviceConfig.egressNetworkConnectorArn);
        return { revisionId: i.description };
      case "UpdateWebFunctionEndpointCommand":
        if (existing?.rejectActivation) throw new Error("Endpoint activation rejected");
        endpoints.set(i.endpointName, i.revisionWeights[0].revisionId);
        return {};
      case "GetWebFunctionCommand":
        if (functionExists) return { functionArn: "arn:test" };
        throw Object.assign(new Error(), { name: "ResourceNotFoundException" });
      case "CreateWebFunctionCommand":
        if (!i.revisionConfig || !i.endpointConfig)
          throw new Error("The revisionConfig and endpointConfig must be specified.");
        functionExists = true;
        endpoints.set(i.endpointConfig.endpointName, undefined);
        revisions.set(i.revisionConfig.description, "revision");
        connectors.set("revision", i.revisionConfig.serviceConfig.egressNetworkConnectorArn);
        return { revision: { revisionId: "revision" } };
      case "GetWebFunctionRevisionCommand":
        return { state: "Active", serviceConfig: { egressNetworkConnectorArn: connectors.get(i.revisionId) },
          description: [...revisions].find(([, id]) => id === i.revisionId)?.[0] };
      case "GetWebFunctionEndpointCommand":
        if (!endpoints.has(i.endpointName))
          throw Object.assign(new Error(), { name: "ResourceNotFoundException" });
        return {
          state: "Active",
          revisionWeights: endpoints.get(i.endpointName)
            ? [{ revisionId: endpoints.get(i.endpointName), weight: 100 }]
            : [],
          domainName: "example.lambda.test",
          functionArn: "arn:test",
        };
      case "CreateWebFunctionEndpointCommand":
        if (endpoints.has(i.endpointName)) throw new Error("Endpoint already exists");
        endpoints.set(i.endpointName, i.revisionWeights[0].revisionId);
        return {};
      case "DeleteWebFunctionEndpointCommand":
        endpoints.delete(i.endpointName);
        return {};
      case "HeadObjectCommand":
        if (i.Key.endsWith("/builder.zip") && !recipes.has(i.Key)) throw Object.assign(new Error(), { name: "NotFound" });
        return {};
      case "DeleteObjectCommand":
      case "DeleteStackCommand":
      case "StopBuildCommand":
        return {};
      default:
        throw new Error("Unexpected AWS request " + name);
    }
  }
  for (const proto of [
    STSClient.prototype,
    CloudFormationClient.prototype,
    CloudFrontClient.prototype,
    CloudFrontKeyValueStoreClient.prototype,
    CloudWatchLogsClient.prototype,
    S3Client.prototype,
    LambdaWebClient.prototype,
  ])
    vi.spyOn(proto, "send").mockImplementation(send);
  const codeBuild = vi.fn(send);
  vi.spyOn(CodeBuildClient.prototype, "send").mockImplementation(codeBuild);
  const run = awsManagedReleases({
    roleArn: "arn:aws:iam::123456789012:role/test",
    region: "us-east-1",
    externalId: "workspace",
    source: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  }, egress);
  return {
    connectors,
    run: () => run(request),
    operations,
    request,
    calls,
    phases,
    codeBuild,
    endpoints,
    jobs, claims, siteOutputs, cacheRelease: () => cacheRelease,
    saved: () => savedJob,
  };
}

it("builds once and promotes static objects before changing the distribution", async () => {
  const f = fixture("static");
  const result = await f.run();
  const builder = f.calls.find(
    (c) => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-builder"),
  );
  expect(
    JSON.parse(builder!.input.TemplateBody).Resources.Builder.Properties.Environment.ComputeType,
  ).toBe("BUILD_GENERAL1_SMALL");
  expect(f.saved()).toBe(firstJob);
  expect(f.request.progress).toHaveBeenCalledWith("fixture build output");
  expect(f.request.progress).toHaveBeenCalledWith("Store (AWS::S3::Bucket) · CREATE_COMPLETE");
  expect(f.request.progress).toHaveBeenCalledWith("Builder (AWS::CodeBuild::Project) · CREATE_COMPLETE");
  expect(result.url).toBe("https://test.cloudfront.net");
  expect(f.request.progress).toHaveBeenCalledWith(
    expect.stringContaining("CloudFormation events: https://"),
  );
  expect(f.operations.indexOf("built")).toBeLessThan(f.operations.indexOf("CopyObjectCommand"));
  expect(f.operations.filter((op) => op === "CopyObjectCommand")).toHaveLength(2);
  expect(f.operations.lastIndexOf("CreateStackCommand")).toBeGreaterThan(
    f.operations.lastIndexOf("CopyObjectCommand"),
  );
  expect(f.operations).not.toContain("DeleteStackCommand");
});

it("records the paid job before making its private build recipe available", async () => {
  const f = fixture("static");
  f.request.saveBuildId = async id => {
    expect(id).toBe(firstJob);
    expect(f.calls.some(c => c.input.Key?.endsWith("builder.zip"))).toBe(false);
  };
  await f.run();
  const keys = f.calls.filter(c => c.name === "PutObjectCommand").map(c => c.input.Key);
  expect(keys.at(-1)).toContain(firstJob + "/builder.zip");
  expect(keys.at(-2)).toContain(firstJob + "/env.json");
});

it("submits a small project definition for a Node release with an oversized recipe and both caches enabled", async () => {
  const f = fixture("node");
  Object.assign(f.request.instructions, {
    pageCache: true, buildCache: true, build: "npm run build\n#" + "x".repeat(26_000),
  });
  f.request.cacheSource = ["git", "owner", "repo"];
  await f.run();
  const created = f.calls.find(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-builder"))!;
  const uploaded = f.calls.find(c => c.name === "PutObjectCommand" && c.input.Key.endsWith(".zip"))!;
  expect(created.input.OnFailure).toBe("DELETE");
  expect(f.calls.indexOf(created)).toBeLessThan(f.calls.indexOf(uploaded));
  expect(uploaded.input.Key).toContain(firstJob + "/builder.zip");
  const source = JSON.parse(created.input.TemplateBody).Resources.Builder.Properties.Source;
  expect(source.Type).toBe("NO_SOURCE");
  expect(f.calls.find(c => c.name === "StartBuildCommand")!.input.buildspecOverride.length).toBeLessThan(25600);
  const input = unzipSync(uploaded.input.Body);
  expect(strFromU8(input["build.py"]).length).toBeGreaterThan(25_600);
  expect(Object.keys(input).sort()).toEqual(["build.py", "checkout.py"]);
  expect(f.operations).toContain("StartBuildCommand");
});

it("stops the job before running repository code if its private input cannot be uploaded", async () => {
  const f = fixture("node");
  const s3 = vi.mocked(S3Client.prototype.send);
  s3.mockImplementationOnce(async () => ({})); // claim
  s3.mockRejectedValueOnce(Object.assign(new Error(), { name: "NotFound" })); // recipe
  s3.mockRejectedValueOnce(new Error("Could not upload the build input"));
  await expect(f.run()).rejects.toThrow("Could not upload the build input");
  expect(f.operations).toContain("StopBuildCommand");
  expect(f.operations).not.toContain("built");
});
it.each(["static", "node"] as const)("creates one HTTPS distribution for the first automatic %s release", async kind => {
  const f = fixture(kind);
  const hostnames = ["app.example.com", "docs.example.com"];
  const certificate = "arn:aws:acm:us-east-1:123456789012:certificate/test";
  const acm = vi.spyOn(ACMClient.prototype, "send").mockImplementation(async () => ({
    CertificateSummaryList: [{ CertificateArn: certificate, SubjectAlternativeNameSummaries: hostnames }],
  }));
  const onFailure = vi.fn();
  f.request.publish = publish => publish({ hostnames, writeValidation: vi.fn(), onFailure });
  await f.run();
  const create = f.calls.filter(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-site"));
  expect(create).toHaveLength(1);
  expect(JSON.parse(create[0].input.TemplateBody).Resources.Distribution.Properties.DistributionConfig)
    .toMatchObject({ Aliases: hostnames, ViewerCertificate: { AcmCertificateArn: certificate } });
  const offset = f.calls.length;
  vi.mocked(f.request.onPhaseMeasured!).mockClear();
  f.request.deploymentId = "next-release";
  await f.run();
  expect(f.request.onPhaseMeasured).not.toHaveBeenCalledWith("edgePublish", expect.anything());
  expect(acm).toHaveBeenCalledTimes(1);
  expect(onFailure).not.toHaveBeenCalled();
  expect(f.calls.slice(offset).filter(c => c.input.StackName?.endsWith("-site") && /^(Update|Create|Delete)/.test(c.name))).toEqual([]);
  expect(f.calls.some(c => c.name === "UpdateDistributionCommand")).toBe(false);
  if (kind === "static") {
    const calls = f.calls.slice(offset);
    const pointer = calls.findIndex(c => c.name === "PutKeyCommand" && c.input.Key === "static");
    expect(pointer).toBeGreaterThan(calls.map(c => c.name).lastIndexOf("CopyObjectCommand"));
    expect(JSON.parse(calls[pointer].input.Value).release).toBe(releaseId("next-release"));
  }
});
it("keeps the previous static release if CloudFront rejects activation and retries the same artifact", async () => {
  const failures = { rejectCacheWrite: false };
  const f = fixture("static", "SUCCEEDED", undefined, failures);
  await f.run();
  const previous = f.cacheRelease();
  f.request.deploymentId = "another-release";
  failures.rejectCacheWrite = true;
  await expect(f.run()).rejects.toThrow("Page cache write failed");
  expect(f.cacheRelease()).toBe(previous);
  failures.rejectCacheWrite = false;
  f.request.previousBuildId = f.saved();
  f.request.buildCompleted = true;
  await f.run();
  expect(JSON.parse(f.cacheRelease()!).release).toBe(releaseId("another-release"));
  expect(f.calls.filter(c => c.name === "UpdateStackCommand" && c.input.StackName.endsWith("-site"))).toEqual([]);
});
it("publishes the provider URL with a warning if certificate retrieval fails", async () => {
  const f = fixture("node");
  vi.spyOn(ACMClient.prototype, "send").mockRejectedValue(new Error("certificate access denied"));
  const onFailure = vi.fn(), writeValidation = vi.fn();
  f.request.publish = publish => publish({ hostnames: ["app.example.com"], writeValidation, onFailure });
  expect((await f.run()).url).toBe("https://test.cloudfront.net");
  expect(onFailure).toHaveBeenCalledOnce();
  expect(writeValidation).not.toHaveBeenCalled();
  const site = f.calls.find(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-site"))!;
  expect(JSON.parse(site.input.TemplateBody).Resources.Distribution.Properties.DistributionConfig.Aliases).toBeUndefined();
});
it("preserves live CloudFront aliases and TLS when migrating an older static release", async () => {
  const f = fixture("static");
  await f.run();
  const stack = f.calls.find(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-site"))!.input.StackName;
  f.siteOutputs.set(stack, { Release: { Value: releaseId("release") } });
  f.request.deploymentId = "next-release";
  await f.run();
  const update = f.calls.find(
    (call) => call.name === "UpdateStackCommand" && call.input.StackName.endsWith("-site"),
  );
  expect(
    JSON.parse(update!.input.TemplateBody).Resources.Distribution.Properties.DistributionConfig,
  ).toMatchObject({
    Aliases: ["site.example.com"],
    ViewerCertificate: { AcmCertificateArn: "owned-arn", SslSupportMethod: "sni-only" },
  });
});
const connectorArn = "arn:aws:lambda:us-east-1:123456789012:network-connector:nc-12345:4";

it("scopes private egress to initial and later revisions and refuses to reuse a mismatched revision", async () => {
  const f = fixture("node", "SUCCEEDED", undefined, undefined, { projectId: "project", arn: connectorArn });
  await f.run();
  expect(f.calls.find(c => c.name === "CreateWebFunctionCommand")!.input.revisionConfig.serviceConfig)
    .toMatchObject({ egressNetworkConnectorArn: connectorArn });
  f.request.deploymentId = "second-deployment";
  await f.run();
  const revision = f.calls.find(c => c.name === "CreateWebFunctionRevisionCommand")!.input;
  expect(revision.serviceConfig.egressNetworkConnectorArn).toBe(connectorArn);
  f.connectors.delete(revision.description);
  const before = f.calls.length;
  await expect(f.run()).rejects.toThrow("different network access");
  expect(f.calls.slice(before).some(c => c.name === "UpdateWebFunctionEndpointCommand")).toBe(false);
});

it.each([undefined, { projectId: "different", arn: connectorArn }])("does not grant network access through application variables (%j)", async grant => {
  const f = fixture("node", "SUCCEEDED", undefined, undefined, grant);
  f.request.runtimeEnv.OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN = connectorArn;
  await f.run();
  expect(f.calls.find(c => c.name === "CreateWebFunctionCommand")!.input.revisionConfig.serviceConfig)
    .not.toHaveProperty("egressNetworkConnectorArn");
});

it.each([connectorArn.slice(0, -2), connectorArn.replace("us-east-1", "us-east-2"),
  connectorArn.replace("123456789012", "111122223333")])("rejects an invalid or out-of-scope connector before AWS calls (%s)", async arn => {
  const f = fixture("node", "SUCCEEDED", undefined, undefined, { projectId: "project", arn });
  await expect(f.run()).rejects.toThrow("versioned Lambda network connector");
  expect(f.calls).toEqual([]);
});

it.each([true, false])("redeploys Node to the same function, endpoint and site stack (page cache %s)", async pageCache => {
  const f = fixture("node");
  f.request.instructions.pageCache = pageCache;
  const first = await f.run();
  const fn = f.calls.find(c => c.name === "CreateWebFunctionCommand")!.input;
  const site = f.calls.find(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-site"))!.input.StackName;
  const previousCalls = f.calls.length;

  f.request.deploymentId = "second-deployment";
  const second = await f.run();
  const update = f.calls.slice(previousCalls);
  expect(second.url).toBe(first.url);
  expect(second.revision).not.toBe(first.revision);
  expect(update.some(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-builder"))).toBe(false);
  expect(update.find(c => c.name === "StartBuildCommand")?.input.projectName).toBe(projectBuilder);
  expect(update.filter(c => c.name === "CreateWebFunctionCommand" || c.name === "CreateWebFunctionEndpointCommand")).toEqual([]);
  expect(update.find(c => c.name === "CreateWebFunctionRevisionCommand")?.input.functionName).toBe(fn.functionName);
  expect(update.find(c => c.name === "UpdateWebFunctionEndpointCommand")?.input).toMatchObject({
    functionName: fn.functionName,
    endpointName: fn.endpointConfig.endpointName,
    revisionWeights: [{ revisionId: second.revision, weight: 100 }],
  });
  expect(update.filter(c => c.input.StackName === site && ["CreateStackCommand", "UpdateStackCommand", "DeleteStackCommand"].includes(c.name))
    .map(c => c.name)).toEqual([]);
  expect(update.filter(c => c.name === "PutKeyCommand")).toHaveLength(pageCache ? 1 : 0);
  if (pageCache) expect(update.findIndex(c => c.name === "PutKeyCommand")).toBeLessThan(update.findIndex(c => c.name === "UpdateWebFunctionEndpointCommand"));
  const retries = f.calls.length;
  expect((await f.run()).revision).toBe(second.revision);
  expect(f.calls.slice(retries).some(c => c.name === "PutKeyCommand" || c.name === "UpdateWebFunctionEndpointCommand")).toBe(false);
});
it.each(["nextjs", "node"])(
  "pins the Lambda revision and serves built Next assets for a %s project",
  async (stack) => {
    const f = fixture("node");
    f.request.instructions.stack = stack;
    f.request.instructions.buildSize = "2xlarge";
    f.request.buildEnv = { SHARED: "both", COMPILE_ONLY: "build" };
    f.request.runtimeEnv = { SHARED: "both", SERVE_ONLY: "runtime" };
    expect((await f.run()).url).toBe("https://test.cloudfront.net");
    expect(f.calls.find(c => c.name === "StartBuildCommand")?.input).toMatchObject({
      environmentTypeOverride: "ARM_CONTAINER", computeTypeOverride: "BUILD_GENERAL1_2XLARGE",
    });
    const distribution = JSON.parse(
      f.calls.find((c) => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-site"))!
        .input.TemplateBody,
    );
    const config = distribution.Resources.Distribution.Properties.DistributionConfig;
    expect(config.DefaultCacheBehavior).toMatchObject({
      TargetOriginId: "app",
      AllowedMethods: expect.arrayContaining(["POST", "PATCH"]),
      CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
    });
    expect(config.CacheBehaviors[0]).toMatchObject({
      PathPattern: "/shop/_next/static/*",
      TargetOriginId: "site",
    });
    const assetCopy = f.calls.find(
      (c) => c.name === "CopyObjectCommand" && c.input.Key.startsWith("cdn/shop/_next/static/"),
    );
    expect(assetCopy?.input.IfNoneMatch).toBe("*");
    expect(f.calls.indexOf(assetCopy!)).toBeLessThan(
      f.calls.findIndex((c) => c.name === "CreateWebFunctionCommand"),
    );
    const create = f.calls.find((c) => c.name === "CreateWebFunctionCommand")!.input;
    const stagedEnv = f.calls.find(call => call.name === "PutObjectCommand" && call.input.Key.endsWith("/env.json"));
    expect(JSON.parse(stagedEnv!.input.Body)).toEqual(f.request.buildEnv);
    expect(create.revisionConfig.serviceConfig.environmentVariables).toEqual({
      ...f.request.runtimeEnv, AWS_LAMBDA_NODEJS_ENTRYPOINT: "openship-bootstrap.mjs",
    });
    expect(create.endpointConfig).toEqual({
      endpointName: "live",
      endpointType: "HomeRegion",
      authType: "ApplicationManaged",
      autoDeploymentMode: "Disabled",
    });
    expect(f.operations).not.toContain("CreateWebFunctionEndpointCommand");
    const code = create.revisionConfig.buildConfig.codeConfig.s3Object;
    expect(code).toMatchObject({
      bucket: "bucket",
      key: expect.stringMatching(/^published\/.+\/app.zip$/),
      versionId: "version",
    });
    expect(f.operations.indexOf("GetWebFunctionRevisionCommand")).toBeLessThan(
      f.operations.indexOf("UpdateWebFunctionEndpointCommand"),
    );
  },
);
it("restores the live endpoint when it was removed from an owned function", async () => {
  const f = fixture("node", "SUCCEEDED", undefined, { missingEndpoint: true });
  await f.run();
  expect(f.operations).not.toContain("CreateWebFunctionCommand");
  expect(f.calls.filter((call) => call.name === "CreateWebFunctionEndpointCommand")).toEqual([
    expect.objectContaining({
      input: expect.objectContaining({
        endpointName: "live",
        autoDeploymentMode: "Disabled",
        revisionWeights: [{ revisionId: releaseId("release"), weight: 100 }],
      }),
    }),
  ]);
});
it("keeps the current site on a failed build", async () => {
  const f = fixture("static", "FAILED");
  await expect(f.run()).rejects.toThrow("CodeBuild FAILED");
  expect(f.operations).not.toContain("StopBuildCommand");
  expect(f.operations).not.toContain("CopyObjectCommand");
  expect(f.operations).not.toContain("DeleteStackCommand");
});
it("resumes the saved AWS job without starting a second paid build", async () => {
  const f = fixture("node");
  f.request.previousBuildId = "builder:job";
  await f.run();
  expect(f.operations).not.toContain("StartBuildCommand");
  expect(f.operations).not.toContain("PutObjectCommand");
});

it("does not provision or start a job when recovery finds a pre-build interruption", async () => {
  const f = fixture("static");
  f.request.recovering = true;
  await expect(f.run()).rejects.toMatchObject({ code: "DEPLOYMENT_INTERRUPTED" });
  expect(f.operations).not.toContain("StartBuildCommand");
  expect(f.operations).not.toContain("CreateStackCommand");
  expect(f.operations).not.toContain("built");
});

it("recovers a job accepted before saving its ID and never submits a missing job", async () => {
  const f = fixture("static");
  const first = await f.run();
  f.request.recovering = true;
  f.request.saveBuildId = vi.fn(async () => {});
  expect((await f.run()).revision).toBe(first.revision);
  expect(f.request.saveBuildId).toHaveBeenCalledWith(firstJob);
  f.request.deploymentId = "not-submitted";
  await expect(f.run()).rejects.toMatchObject({ code: "DEPLOYMENT_INTERRUPTED" });
  expect(f.operations.filter(name => name === "StartBuildCommand")).toHaveLength(1);
});

it("keeps an interrupted publish recoverable if AWS loses the response", async () => {
  const f = fixture("static");
  await f.run();
  f.request.recovering = true;
  f.request.previousBuildId = firstJob;
  f.request.buildCompleted = true;
  f.request.publish = async () => { throw Object.assign(new Error("timeout"), { $metadata: { httpStatusCode: 503 } }); };
  await expect(f.run()).rejects.toMatchObject({ code: "MANAGED_RELEASE_PENDING" });
  expect(f.operations.filter(name => name === "StartBuildCommand")).toHaveLength(1);
});

function dnsError(hostname: string, code = "ENOTFOUND") {
  return Object.assign(new Error(`getaddrinfo ${code} ${hostname}`), {
    code,
    syscall: "getaddrinfo",
    hostname,
  });
}

it("uses the SDK retry budget for role assumption and reports DNS failure before preparing storage", async () => {
  const f = fixture("static");
  const hostname = "sts.us-east-1.amazonaws.com";
  vi.mocked(STSClient.prototype.send).mockRestore();
  const transport = vi
    .spyOn(NodeHttpHandler.prototype, "handle")
    .mockRejectedValue(dnsError(hostname));
  vi.stubEnv("AWS_MAX_ATTEMPTS", "2");
  try {
    await expect(f.run()).rejects.toThrow(
      `The OpenShip API host could not resolve ${hostname} (ENOTFOUND)`,
    );
    expect(transport).toHaveBeenCalledTimes(2);
    expect(f.request.progress).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("assuming the deployment role"));
    expect(f.operations).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reuses the job already created for this deployment", async () => {
  const f = fixture("static");
  f.claims.add("source/" + releaseId("release") + "/build-start");
  f.jobs.set(firstJob, { id: firstJob, projectName: projectBuilder, environment: { environmentVariables: [
    { name: releaseVariable, value: releaseId("release") },
  ] } });
  await f.run();
  expect(f.operations).not.toContain("StartBuildCommand");
  expect(f.saved()).toBe(firstJob);
});

it("uses CodeBuild's BUILD timestamps and freezes once before publishing", async () => {
  const f = fixture("static");
  f.phases.push("QUEUED", "PRE_BUILD", "BUILD", "BUILD");
  let now = 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const send = f.codeBuild.getMockImplementation()!;
  f.codeBuild.mockImplementation(command => {
    if (command.constructor.name === "BatchGetBuildsCommand") {
      if (f.phases[0] === "BUILD") now += 30_000;
    }
    return send(command);
  });
  await f.run();
  expect(vi.mocked(f.request.onBuildTiming!).mock.calls).toEqual([
    [firstJob, new Date(60000).toISOString(), null],
    [firstJob, new Date(60000).toISOString(), 6250],
  ]);
  expect(f.request.progress).toHaveBeenCalledWith("CodeBuild · build in progress · 60s in this phase");
  expect(vi.mocked(f.request.onPhaseMeasured!).mock.calls).toEqual([
    ["builderSetup", expect.any(Number)], ["jobQueue", 2000], ["workerProvision", 6600], ["sourceCheckout", 37], ["installCommand", 4200], ["buildCommand", 700], ["artifactUpload", 900], ["edgePublish", expect.any(Number)], ["edgeCache", expect.any(Number)],
  ]);
});

it("stops the accepted CodeBuild job when cancellation wins before the job ID is saved", async () => {
  const f = fixture("static");
  const controller = new AbortController();
  f.request.signal = controller.signal;
  f.request.saveBuildId = async () => {
    controller.abort();
    throw controller.signal.reason;
  };
  await expect(f.run()).rejects.toMatchObject({ name: "AbortError" });
  expect(f.calls.filter(call => call.name === "StopBuildCommand").map(call => call.input))
    .toEqual([{ id: firstJob }]);
  expect(f.operations).not.toContain("DeleteStackCommand");
  expect(f.operations).not.toContain("built");
});

it("reports a CodeBuild lookup failure without replaying build orchestration", async () => {
  const f = fixture("static");
  const hostname = "codebuild.us-east-1.amazonaws.com";
  f.codeBuild.mockRejectedValue(dnsError(hostname, "EAI_AGAIN"));
  await expect(f.run()).rejects.toThrow(
    `The OpenShip API host could not resolve ${hostname} (EAI_AGAIN)`,
  );
  expect(f.codeBuild).toHaveBeenCalledTimes(1);
  expect(f.operations).not.toContain("built");
});

it("preserves AWS permission errors", async () => {
  const f = fixture("static");
  const denied = Object.assign(new Error("Access denied"), { name: "AccessDeniedException" });
  vi.mocked(STSClient.prototype.send).mockRejectedValueOnce(denied);
  await expect(f.run()).rejects.toBe(denied);
  expect(f.operations).toEqual([]);
});

it("stops before storage if cancelled while connecting", async () => {
  const f = fixture("static");
  const controller = new AbortController();
  f.request.signal = controller.signal;
  vi.mocked(STSClient.prototype.send).mockImplementationOnce(async (_command, { abortSignal }) => {
    controller.abort();
    expect(abortSignal?.aborted).toBe(true);
    throw controller.signal.reason;
  });
  await expect(f.run()).rejects.toMatchObject({ name: "AbortError" });
  expect(f.operations).toEqual([]);
});
it("waits until pre-build to issue checkout access and erases the delivered version", async () => {
  const f = fixture("static");
  f.phases.push("QUEUED", "PRE_BUILD");
  const url = "https://archive.example/pinned?grant=private";
  f.request.checkout = vi.fn(async () => {
    expect(f.operations.filter((op) => op === "BatchGetBuildsCommand")).toHaveLength(2);
    return { method: "archive", url } as const;
  });
  await f.run();
  const supplied = f.calls.filter((call) => JSON.stringify(call.input).includes(url));
  expect(supplied).toEqual([
    {
      name: "PutObjectCommand",
      input: expect.objectContaining({
        Key: expect.stringMatching(/\/checkout\.json$/),
        ServerSideEncryption: "AES256",
      }),
    },
  ]);
  expect(f.calls.filter((c) => c.name === "DeleteObjectCommand")[0]?.input).toMatchObject({
    Key: supplied[0].input.Key,
    VersionId: "version-1",
  });
});
it("resumes a job already in pre-build without issuing another checkout grant", async () => {
  const f = fixture("static", "SUCCEEDED", "previous-version");
  f.request.previousBuildId = "builder:job";
  f.phases.push("PRE_BUILD");
  await f.run();
  expect(f.request.checkout).not.toHaveBeenCalled();
  expect(f.operations).not.toContain("StartBuildCommand");
  expect(f.calls.find((call) => call.name === "DeleteObjectCommand")?.input.VersionId).toBe(
    "previous-version",
  );
});
it("erases the losing credential version if workers authorize the same build concurrently", async () => {
  const f = fixture("node");
  const s3 = new S3Client({});
  try {
    const authorize = () =>
      deliverCheckout(s3, "bucket", "release", f.request.checkout, f.request.signal);
    expect(await Promise.all([authorize(), authorize()])).toEqual(["version-1", "version-1"]);
    expect(
      f.calls
        .filter((call) => call.name === "DeleteObjectCommand")
        .map((call) => call.input.VersionId),
    ).toEqual(["version-2"]);
    expect(await authorize()).toBe("version-1");
    expect(f.request.checkout).toHaveBeenCalledTimes(2);
  } finally {
    s3.destroy();
  }
});
it("restricts build writes to staging and scopes the private origin to published objects", () => {
  const build = projectBuilderTemplate("store", "logs");
  const rules = build.Resources.Role.Properties.Policies[0].PolicyDocument.Statement;
  const job = "${codebuild:BuildArn}";
  expect(rules.find(r => r.Action.includes("s3:PutObject"))?.Resource).toEqual([
    "arn:aws:s3:::store/staging/" + job + "/*",
    "arn:aws:s3:::store/staging/build-cache/jobs/" + job + "/*",
  ]);
  expect(rules.find(r => r.Action.includes("s3:DeleteObjectVersion"))?.Resource).toBe(
    "arn:aws:s3:::store/source/" + job + "/checkout.json",
  );
  expect(rules.filter(r => r.Action.some(s => s.startsWith("s3:") && s.includes("Object"))).every(r => JSON.stringify(r.Resource).includes(job))).toBe(true);
  const site = staticTemplate("store", "us-east-1", "release");
  expect(site.Resources.SitePolicy.Properties.PolicyDocument.Statement[0].Resource).toBe(
    "arn:aws:s3:::store/published/*",
  );
  expect(site.Resources.ReleasePaths.Properties.FunctionCode).toContain("store.get('static'");
});

it("replays publication from completed staging after a controller restart", async () => {
  const f = fixture("static");
  f.request.previousBuildId = "builder:job";
  f.request.buildCompleted = true;
  await f.run();
  expect(f.operations).not.toContain("BatchGetBuildsCommand");
  expect(f.operations).not.toContain("StartBuildCommand");
  expect(f.operations).toContain("CopyObjectCommand");
});

it.each([true, false])(
  "switches an existing Lambda revision only after delivery is ready (failure %s)",
  async (rejectDelivery) => {
    const f = fixture("node", "SUCCEEDED", undefined, { rejectDelivery });
    f.request.instructions.stack = "nextjs";
    if (rejectDelivery) {
      await expect(f.run()).rejects.toThrow("Distribution update failed");
      expect(f.operations).not.toContain("UpdateWebFunctionEndpointCommand");
    } else {
      expect((await f.run()).url).toBe("https://test.cloudfront.net");
      const policyIndex = f.calls.findIndex(
        (call) => call.name === "UpdateStackCommand" && call.input.TemplateBody.includes("cdn/*"),
      );
      expect(policyIndex).toBeGreaterThan(-1);
      expect(f.operations.indexOf("UpdateWebFunctionEndpointCommand")).toBeGreaterThan(policyIndex);
    }
  },
);

it("preserves the serving origin across failed and retried cache mode changes", async () => {
  const failure = { rejectDelivery: false, rejectCacheWrite: false };
  const f = fixture("node", "SUCCEEDED", undefined, failure);
  await f.run();
  const before = f.endpoints.get("live");
  f.request.deploymentId = "enable-pages";
  f.request.instructions.stack = "nextjs";
  f.request.instructions.pageCache = true;
  f.request.cacheSource = ["git", "team", "repo", "production", "main"];
  failure.rejectDelivery = true;
  await expect(f.run()).rejects.toThrow("Distribution update failed");
  expect(f.endpoints.get("live")).toBe(before);
  expect([...f.endpoints.keys()]).toEqual(["live"]);
  const grant = f.calls.findIndex(
    (c) => c.name === "UpdateStackCommand" && c.input.TemplateBody.includes("cdn/*"),
  );
  const switchSite = f.calls.findIndex(
    (c) => c.name === "UpdateStackCommand" && c.input.StackName.endsWith("-site"),
  );
  expect(grant).toBeGreaterThan(-1);
  expect(grant).toBeLessThan(switchSite);
  failure.rejectDelivery = false;
  await f.run();
  expect([...f.endpoints.keys()]).toEqual(["pages"]);
  const current = f.endpoints.get("pages");
  const delivery = f.calls
    .filter((c) => c.name === "UpdateStackCommand" && c.input.StackName.endsWith("-site"))
    .at(-1)!;
  const template = JSON.parse(delivery.input.TemplateBody);
  expect(template.Outputs.PageCacheStoreArn.Value).toContain(":key-value-store/");
  expect(template.Resources.PageRequests.Properties.FunctionCode).not.toContain(releaseId("enable-pages"));
  expect(template.Resources.PageCache.Properties.CachePolicyConfig.MinTTL).toBe(0);
  expect(f.calls.filter(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-builder"))).toHaveLength(1);
  f.request.deploymentId = "next-pages";
  failure.rejectCacheWrite = true;
  await expect(f.run()).rejects.toThrow("Page cache write failed");
  expect(f.endpoints.get("pages")).toBe(current);
  failure.rejectCacheWrite = false;
  failure.rejectDelivery = true;
  f.request.deploymentId = "disable-pages";
  f.request.instructions.pageCache = false;
  await expect(f.run()).rejects.toThrow("Distribution update failed");
  expect(f.endpoints.get("pages")).toBe(current);
  failure.rejectDelivery = false;
  await f.run();
  expect([...f.endpoints.keys()]).toEqual(["live"]);
  const uncached = f.calls
    .filter((c) => c.name === "UpdateStackCommand" && c.input.StackName.endsWith("-site"))
    .at(-1)!;
  expect(JSON.parse(uncached.input.TemplateBody).Resources.PageCache).toBeUndefined();
});

it("rejects a mismatched saved job without stopping or publishing it", async () => {
  const f = fixture("node");
  f.jobs.set(firstJob, { id: firstJob, projectName: projectBuilder,
    environment: { environmentVariables: [{ name: releaseVariable, value: releaseId("another-release") }] } });
  f.request.previousBuildId = firstJob;
  await expect(f.run()).rejects.toThrow("belongs to this deployment");
  expect(f.operations).not.toContain("StopBuildCommand");
  expect(f.operations).not.toContain("built");
});

it("resumes publication from the completed job workspace without stopping or rebuilding it", async () => {
  const f = fixture("node");
  const first = await f.run();
  const before = f.calls.length;
  f.request.previousBuildId = firstJob;
  f.request.buildCompleted = true;
  expect((await f.run()).revision).toBe(first.revision);
  const replay = f.calls.slice(before);
  expect(replay.filter(c => ["StartBuildCommand", "StopBuildCommand", "PutObjectCommand"].includes(c.name))).toEqual([]);
  expect(decodeURIComponent(replay.find(c => c.name === "CopyObjectCommand")?.input.CopySource)).toContain(firstJob + "/app.zip");
});

it("upgrades an existing release-specific page viewer once and preserves its custom domain", async () => {
  const f = fixture("node");
  f.request.instructions.pageCache = true;
  await f.run();
  const site = [...f.siteOutputs.keys()].find(name => name.endsWith("-site"))!;
  f.siteOutputs.set(site, { PageCacheRelease: { Value: releaseId("release") } });
  f.request.deploymentId = "upgrade";
  const before = f.calls.length;
  await f.run();
  const changes = f.calls.slice(before);
  const updated = changes.find(c => c.name === "UpdateStackCommand" && c.input.StackName === site)!;
  const template = JSON.parse(updated.input.TemplateBody);
  expect(template.Resources.Distribution.Properties.DistributionConfig.Aliases).toEqual(["site.example.com"]);
  expect(template.Resources.PageRequests.Properties.FunctionConfig.KeyValueStoreAssociations).toEqual([{ KeyValueStoreARN: template.Outputs.PageCacheStoreArn.Value }]);
  expect(changes.findIndex(c => c.name === "UpdateWebFunctionEndpointCommand")).toBeGreaterThan(changes.indexOf(updated));
});

it("restores the previous cache generation after a rejected Lambda activation", async () => {
  const failures = { rejectActivation: false };
  const f = fixture("node", "SUCCEEDED", undefined, failures);
  f.request.instructions.pageCache = true;
  const first = await f.run();
  const servingKey = f.cacheRelease();
  failures.rejectActivation = true;
  f.request.deploymentId = "rejected";
  await expect(f.run()).rejects.toThrow("Endpoint activation rejected");
  expect(f.endpoints.get("pages")).toBe(first.revision);
  expect(f.cacheRelease()).toBe(servingKey);
  failures.rejectActivation = false;
  expect((await f.run()).url).toBe(first.url);
  expect(f.cacheRelease()).toBe(releaseId("rejected"));
});

it("checks out, builds and serves two Node releases on the same endpoint across a failed deployment", async () => {
  const { codeBuildWorkerFixture } = await import("../../../../test/helpers/codebuild-worker");
  const worker = await codeBuildWorkerFixture();
  const f = fixture("node");
  Object.assign(f.request.instructions, { pageCache: true, install: "", build: "node build.cjs", entrypoint: "server.cjs" });
  f.request.buildEnv = { COMPILE: "build" };
  f.request.runtimeEnv = { SERVE: "runtime" };
  f.request.checkout = async () => ({ method: "archive", url: worker.source(f.request.deploymentId) });
  const s3 = vi.mocked(S3Client.prototype.send);
  const send = s3.getMockImplementation()!;
  s3.mockImplementation(async (command, ...args) => {
    const input = command.input as Record<string, any>;
    const type = command.constructor.name;
    if (type === "PutObjectCommand") await worker.put(input.Key, input.Body);
    if (type === "GetObjectCommand" && input.Key.endsWith("/checkout.version")) {
      const bytes = await worker.get(input.Key).catch(() => undefined);
      if (!bytes) throw Object.assign(new Error(), { name: "NoSuchKey" });
      return { Body: { transformToString: async () => bytes.toString() } };
    }
    if (type === "CopyObjectCommand")
      await worker.put(input.Key, await worker.get(decodeURIComponent(input.CopySource.slice("bucket/".length))));
    return send.call(s3, command, ...args);
  });
  const codeBuild = f.codeBuild.getMockImplementation()!;
  let checked = false;
  f.codeBuild.mockImplementation(async command => {
    if (command.constructor.name !== "BatchGetBuildsCommand") return codeBuild(command);
    if (!checked) {
      checked = true;
      return { builds: [{ id: command.input.ids[0], buildStatus: "IN_PROGRESS", currentPhase: "PRE_BUILD" }] };
    }
    const start = f.calls.filter(c => c.name === "StartBuildCommand").at(-1)!;
    const arn = "arn:aws:codebuild:us-east-1:123456789012:build/" + command.input.ids[0];
    return { builds: [{ id: command.input.ids[0], buildStatus: await worker.build(arn, start.input.buildspecOverride) }] };
  });
  try {
    f.request.deploymentId = "first";
    const first = await f.run();
    expect(await worker.serve("published/" + releaseId("first") + "/app.zip", f.request.runtimeEnv)).toBe("first:build:runtime");
    f.request.deploymentId = "broken";
    checked = false;
    await expect(f.run()).rejects.toThrow("CodeBuild FAILED");
    expect(f.endpoints.get("pages")).toBe(first.revision);
    expect(f.cacheRelease()).toBe(releaseId("first"));
    f.request.deploymentId = "second";
    checked = false;
    const second = await f.run();
    expect(second.url).toBe(first.url);
    expect(f.endpoints.get("pages")).toBe(second.revision);
    expect(await worker.serve("published/" + releaseId("second") + "/app.zip", f.request.runtimeEnv)).toBe("second:build:runtime");
    expect(f.calls.filter(c => c.name === "CreateStackCommand" && c.input.StackName.endsWith("-builder"))).toHaveLength(1);
    expect(f.calls.filter(c => c.name === "UpdateStackCommand" && c.input.StackName.endsWith("-site"))).toEqual([]);
  } finally { await worker.close(); }
}, 60_000);
