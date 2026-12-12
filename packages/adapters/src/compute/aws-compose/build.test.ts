import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { CodeBuildClient } from "@aws-sdk/client-codebuild";
import { ECRClient } from "@aws-sdk/client-ecr";
import { S3Client } from "@aws-sdk/client-s3";
import { strFromU8, unzipSync } from "fflate";
import type { AwsComposeService } from "@repo/core";
import type { ManagedReleaseRequest } from "../managed-release";
import { releaseId } from "../aws-release/build";
import { releaseVariable } from "../aws-release/project-builder";
import { awsReleaseName } from "../aws-release/remove";
import { buildComposeImages, cancelComposeBuild, removeComposeBuilds } from "./build";

const account = "123456789012";
const options = {
  roleArn: `arn:aws:iam::${account}:role/deploy`,
  region: "us-east-1",
  externalId: "workspace",
};
const name = awsReleaseName(options, "project");
const builder = name + "-image-builder";
const jobId = builder + ":job";
const store = name + "-images";
const uri = `${account}.dkr.ecr.us-east-1.amazonaws.com/${store}`;
const release = releaseId("deployment");
const workspace = `source/arn:aws:codebuild:us-east-1:${account}:build/${jobId}/`;
const digest = "sha256:" + "a".repeat(64);

afterEach(() => vi.restoreAllMocks());

function service(name: string, settings: Partial<AwsComposeService>): AwsComposeService {
  return {
    name,
    target: "fargate",
    rebuild: true,
    cpu: 256,
    memory: 512,
    replicas: 1,
    storageGiB: 20,
    volumes: [],
    ports: [],
    dependsOn: [],
    secretKeys: [],
    ...settings,
  };
}

function fixture() {
  const request: ManagedReleaseRequest = {
    projectId: "project",
    deploymentId: "deployment",
    instructions: {
      root: "apps",
      output: ".",
      install: "",
      build: "",
      kind: "compose",
      buildSize: "large",
    },
    compose: {
      services: [
        service("app", {
          build: "apps/api",
          dockerfile: "Dockerfile.prod",
          buildArgs: { FOO: "explicit-arg" },
          image: "ignore",
        }),
        service("cron", { target: "schedule", build: "cron" }),
        service("task", { target: "job", image: "alpine:3" }),
        service("worker", { build: ".", rebuild: false }),
        service("database", { target: "postgres", image: "postgres:16" }),
        service("cache", { target: "existing", image: "redis:7" }),
      ],
      previousImages: { worker: uri + "@" + digest },
    },
    buildEnv: { IMPLICIT: "implicit-env" },
    runtimeEnv: { TOKEN: "runtime-only" },
    signal: new AbortController().signal,
    progress: vi.fn(),
    checkout: vi.fn(async () => ({
      method: "archive" as const,
      url: "https://archive.invalid/fixture",
    })),
    publish: vi.fn(),
    saveBuildId: vi.fn(),
    onPhaseMeasured: vi.fn(),
    onBuildTiming: vi.fn(),
  };
  const stacks = new Set<string>();
  const calls: { name: string; input: Record<string, any> }[] = [];
  const state = {
    status: "SUCCEEDED",
    release,
    digest,
    owner: "project",
    id: jobId,
    preBuild: false,
    missing: false,
  };
  async function send(command: { constructor: { name: string }; input: Record<string, any> }) {
    const name = command.constructor.name;
    const i = command.input;
    calls.push({ name, input: i });
    switch (name) {
      case "DescribeStacksCommand":
        if (!stacks.has(i.StackName))
          throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
        return {
          Stacks: [
            {
              StackId: i.StackName,
              StackName: i.StackName,
              StackStatus: "CREATE_COMPLETE",
              Tags: [{ Key: "openship:project", Value: state.owner }],
              Outputs: Object.entries(
                i.StackName === store
                  ? { Bucket: "bucket", LogGroup: "logs", Repository: uri }
                  : { Builder: builder },
              ).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
            },
          ],
        };
      case "CreateStackCommand":
        stacks.add(i.StackName);
        return {};
      case "DeleteStackCommand":
        stacks.delete(i.StackName);
        return {};
      case "DescribeStackEventsCommand":
        return {};
      case "HeadObjectCommand":
        throw Object.assign(new Error(), { name: "NotFound" });
      case "GetObjectCommand":
        throw Object.assign(new Error(), { name: "NoSuchKey" });
      case "PutObjectCommand":
        return { VersionId: "version" };
      case "ListObjectVersionsCommand":
      case "DeleteObjectCommand":
        return {};
      case "StartBuildCommand":
        return { build: { id: state.id } };
      case "ListBuildsForProjectCommand":
        return { ids: state.missing ? [] : [state.id] };
      case "StopBuildCommand":
        state.status = "STOPPED";
        return {};
      case "BatchGetBuildsCommand": {
        const preBuild = state.preBuild;
        state.preBuild = false;
        return {
          builds: [
            {
              id: state.id,
              projectName: builder,
              environment: {
                environmentVariables: [{ name: releaseVariable, value: state.release }],
              },
              buildStatus: preBuild ? "IN_PROGRESS" : state.status,
              currentPhase: preBuild ? "PRE_BUILD" : "COMPLETED",
              logs: { groupName: "logs", streamName: "stream" },
              phases: preBuild
                ? []
                : [{ phaseType: "BUILD", startTime: new Date(1000), endTime: new Date(2500) }],
              exportedEnvironmentVariables: [
                { name: "OPENSHIP_COMMAND_TIMES", value: ",1250,250" },
                { name: "OPENSHIP_CHECKOUT_MS", value: "500" },
              ],
            },
          ],
        };
      }
      case "GetLogEventsCommand":
        return { events: [{ message: "[OpenShip] Docker output" }] };
      case "DescribeImagesCommand":
        return {
          imageDetails: [
            {
              repositoryName: store,
              registryId: account,
              imageDigest: state.digest,
              imageTags: i.imageIds.map((id: { imageTag: string }) => id.imageTag),
            },
          ],
        };
      default:
        throw new Error("Unexpected AWS request " + name);
    }
  }
  for (const proto of [
    CloudFormationClient.prototype,
    CloudWatchLogsClient.prototype,
    CodeBuildClient.prototype,
    ECRClient.prototype,
    S3Client.prototype,
  ])
    vi.spyOn(proto, "send").mockImplementation(send);
  return {
    request,
    calls,
    stacks,
    state,
    inputs: (name: string) => calls.filter((c) => c.name === name).map((c) => c.input),
    run: () => buildComposeImages(options, request, name, request.signal),
  };
}

it("builds selected contexts once, uses job-scoped checkout and pins verified ECR digests", async () => {
  const f = fixture();
  f.state.preBuild = true;
  const images = await f.run();
  expect(images).toEqual({
    app: uri + "@" + digest,
    cron: uri + "@" + digest,
    task: "alpine:3",
    worker: uri + "@" + digest,
  });
  const stacks = f.inputs("CreateStackCommand");
  expect(stacks.map((s) => s.StackName)).toEqual([store, builder]);
  const storage = JSON.parse(stacks[0].TemplateBody).Resources;
  expect(storage.Repository).toMatchObject({
    Type: "AWS::ECR::Repository",
    Properties: { ImageTagMutability: "IMMUTABLE", EmptyOnDelete: true },
  });
  expect(storage.Store.Properties.VersioningConfiguration.Status).toBe("Enabled");
  const builderResources = JSON.parse(stacks[1].TemplateBody).Resources;
  expect(builderResources.Builder.Properties.Environment.PrivilegedMode).toBe(true);
  const role = builderResources.Role.Properties;
  const statements = role.Policies[0].PolicyDocument.Statement;
  expect(statements.filter((s: { Resource: unknown }) => s.Resource === "*")).toEqual([
    { Effect: "Allow", Action: ["ecr:GetAuthorizationToken"], Resource: "*" },
  ]);
  expect(statements).toContainEqual(
    expect.objectContaining({
      Action: expect.arrayContaining(["ecr:PutImage"]),
      Resource: `arn:aws:ecr:us-east-1:${account}:repository/${store}`,
    }),
  );
  expect(JSON.stringify(role)).toContain("${codebuild:BuildArn}");
  expect(JSON.stringify(role)).not.toMatch(/s3:PutObject|ecr:Delete|env.json/);
  expect(f.inputs("StartBuildCommand")).toEqual([
    expect.objectContaining({
      projectName: builder,
      idempotencyToken: release,
      computeTypeOverride: "BUILD_GENERAL1_LARGE",
      environmentTypeOverride: "LINUX_CONTAINER",
    }),
  ]);
  expect(JSON.stringify([stacks, f.inputs("StartBuildCommand")])).not.toMatch(
    /explicit-arg|runtime-only|implicit-env|archive.invalid/,
  );
  const puts = f.inputs("PutObjectCommand");
  const recipe = puts.find((p) => p.Key === workspace + "builder.zip")!;
  expect(recipe).toMatchObject({ ServerSideEncryption: "AES256", IfNoneMatch: "*" });
  const files = unzipSync(recipe.Body);
  const services = JSON.parse(strFromU8(files["images.json"])).services;
  expect(services).toEqual([
    {
      name: "app",
      tag: release + "-" + releaseId("app"),
      context: "apps/api",
      dockerfile: "Dockerfile.prod",
      args: { FOO: "explicit-arg" },
    },
    {
      name: "cron",
      tag: release + "-" + releaseId("cron"),
      context: "cron",
      dockerfile: "Dockerfile",
      args: {},
    },
  ]);
  expect(puts.some((p) => p.Key.endsWith("env.json"))).toBe(false);
  expect(f.request.saveBuildId).toHaveBeenCalledWith(jobId);
  expect(f.request.checkout).toHaveBeenCalledOnce();
  expect(f.request.progress).toHaveBeenCalledWith("Docker output");
  expect(f.request.onBuildTiming).toHaveBeenCalledWith(jobId, new Date(1000).toISOString(), 1500);
  expect(f.request.onPhaseMeasured).toHaveBeenCalledWith("sourceCheckout", 500);
  expect(f.request.onPhaseMeasured).toHaveBeenCalledWith("buildCommand", 1250);
  expect(f.request.onPhaseMeasured).toHaveBeenCalledWith("artifactUpload", 250);
  expect(f.inputs("DeleteObjectCommand")).toEqual([
    expect.objectContaining({
      Key: workspace + "checkout.json",
      VersionId: "version",
    }),
  ]);
  expect(f.inputs("ListObjectVersionsCommand")).toEqual([
    { Bucket: "bucket", ExpectedBucketOwner: account, Prefix: workspace },
  ]);
});

it("skips the builder and Git checkout for image-only deployments and requires a previous image on partial deploys", async () => {
  const f = fixture();
  f.request.compose!.services.splice(0, 2);
  expect(await f.run()).toEqual({ task: "alpine:3", worker: uri + "@" + digest });
  f.request.compose!.previousImages = {};
  await expect(f.run()).rejects.toThrow("worker");
  expect(f.calls).toEqual([]);
  expect(f.request.checkout).not.toHaveBeenCalled();
});

it("recovers an accepted job without recreating its source or submitting another paid job", async () => {
  const f = fixture();
  f.request.recovering = true;
  await expect(f.run()).rejects.toMatchObject({ code: "DEPLOYMENT_INTERRUPTED" });
  f.stacks.add(store).add(builder);
  expect((await f.run()).app).toBe(uri + "@" + digest);
  expect(f.request.saveBuildId).toHaveBeenCalledWith(jobId);
  f.request.previousBuildId = jobId;
  f.request.buildCompleted = true;
  expect((await f.run()).app).toBe(uri + "@" + digest);
  f.state.status = "FAILED";
  await expect(f.run()).rejects.toMatchObject({ code: "MANAGED_BUILD_FAILED" });
  f.state.status = "SUCCEEDED";
  f.state.release = releaseId("other");
  await expect(f.run()).rejects.toMatchObject({ code: "DEPLOYMENT_INTERRUPTED" });
  f.request.previousBuildId = "foreign-builder:job";
  await expect(f.run()).rejects.toMatchObject({ code: "DEPLOYMENT_INTERRUPTED" });
  expect(f.inputs("StartBuildCommand")).toHaveLength(0);
  expect(f.inputs("PutObjectCommand")).toHaveLength(0);
  expect(f.request.checkout).not.toHaveBeenCalled();
});

it("fails closed on unsafe contexts, unsuccessful builds and unverified ECR results", async () => {
  const f = fixture();
  f.request.compose!.services[0].build = "../outside";
  await expect(f.run()).rejects.toThrow("context");
  expect(f.calls).toEqual([]);
  f.request.compose!.services[0].build = ".";
  f.state.status = "FAILED";
  await expect(f.run()).rejects.toMatchObject({ code: "MANAGED_BUILD_FAILED" });
  expect(f.inputs("DescribeImagesCommand")).toHaveLength(0);
  f.state.status = "SUCCEEDED";
  f.state.digest = "not-a-digest";
  await expect(f.run()).rejects.toThrow("unexpected image");
});

it("cancels only this project's verified job and deletes the owned Docker builder before storage", async () => {
  const f = fixture();
  f.stacks.add(store).add(builder);
  f.state.status = "IN_PROGRESS";
  await cancelComposeBuild(options, "project", "deployment", "foreign:job");
  expect(f.inputs("StopBuildCommand")).toEqual([{ id: jobId }]);
  expect(f.inputs("ListObjectVersionsCommand").map((i) => i.Prefix)).toEqual([
    "source/" + release + "/",
    workspace,
  ]);
  expect(f.inputs("DeleteStackCommand")).toHaveLength(0);
  f.state.owner = "another-project";
  await expect(removeComposeBuilds(options, "project", name, f.request.signal)).rejects.toThrow(
    "ownership",
  );
  expect(f.inputs("DeleteStackCommand")).toHaveLength(0);
  f.state.owner = "project";
  await removeComposeBuilds(options, "project", name, f.request.signal);
  expect(f.inputs("DeleteStackCommand")).toEqual([{ StackName: builder }, { StackName: store }]);
  expect(f.inputs("ListObjectVersionsCommand").at(-1)?.Prefix).toBe("");
});
