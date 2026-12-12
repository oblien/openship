import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CodeBuildClient } from "@aws-sdk/client-codebuild";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { STSClient } from "@aws-sdk/client-sts";
import { awsAccountAccess } from "../aws-account";
import { S3Client } from "@aws-sdk/client-s3";
import { cancelReleaseBuild, releaseId } from "./build";
import { removeAwsRelease } from "./remove";

const options = {
  region: "us-east-1",
  roleArn: "arn:aws:iam::123456789012:role/test",
  externalId: "workspace",
};
afterEach(() => vi.restoreAllMocks());

it("rejoins CloudFront deletion by stack ID and removes the builder even if storage is already gone", async () => {
  const { awsReleaseName } = await import("./remove");
  const owner = awsReleaseName(options, "project");
  const pending = owner + "-site";
  const builder = owner + "-builder";
  const deleted: string[] = [];
  const progress = vi.fn(async (_message: string) => {});
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async cmd => {
    const { StackName } = cmd.input as { StackName: string };
    const row = (id: string, status: string) => ({
      Stacks: [{ StackId: id, StackStatus: status, Tags: [{ Key: "openship:project", Value: "project" }] }],
    });
    if (cmd.constructor.name === "DeleteStackCommand") {
      deleted.push(StackName);
      return {};
    }
    if (StackName === pending) return row("site-id", "DELETE_IN_PROGRESS");
    if (StackName === builder) return row("builder-id", "CREATE_COMPLETE");
    if (StackName === "site-id" || StackName === "builder-id") return row(StackName, "DELETE_COMPLETE");
    throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
  });
  await removeAwsRelease(options, "project", "static", undefined, progress);
  expect(deleted).toEqual(["builder-id"]);
  expect(progress.mock.calls.map(([message]) => message)).toEqual([
    "Waiting for AWS to disable and remove the CloudFront distribution.",
    "Removing the CodeBuild project and its role.",
  ]);
});

it("refuses cleanup when an AWS resource belongs to a different project", async () => {
  const cf = vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async () => ({
    Stacks: [{ StackId: "foreign", Tags: [{ Key: "openship:project", Value: "someone-else" }] }],
  }));
  const s3 = vi.spyOn(S3Client.prototype, "send");
  await expect(removeAwsRelease(options, "project", "static")).rejects.toThrow("ownership");
  expect(cf).toHaveBeenCalledTimes(1);
  expect(s3).not.toHaveBeenCalled();
});

it("finishes a retried Node deletion when AWS is already removing the owned function", async () => {
  vi.spyOn(CloudFormationClient.prototype, "send").mockRejectedValue(
    Object.assign(new Error("Stack does not exist"), { name: "ValidationError" }),
  );
  const lambda = vi.spyOn(LambdaWebClient.prototype, "send")
    .mockImplementationOnce(async () => ({ functionArn: "function-arn", state: "Deleting" }))
    .mockImplementationOnce(async () => ({ tags: { "openship:project": "project" } }))
    .mockRejectedValueOnce(Object.assign(new Error("Removed"), { name: "ResourceNotFoundException" }));
  await removeAwsRelease(options, "project", "node");
  expect(lambda.mock.calls.map(([command]) => command.constructor.name)).toEqual([
    "GetWebFunctionCommand", "ListTagsCommand", "GetWebFunctionCommand",
  ]);
});

it("confirms that the owned job stopped and temporary stack disappeared, including a job missing from the list", async () => {
  const source = "source/" + releaseId("deployment") + "/";
  const staging = "staging/" + releaseId("deployment") + "/";
  const cf = vi.spyOn(CloudFormationClient.prototype, "send").mockImplementationOnce(async () => ({
    Stacks: [
      {
        StackId: "owned",
        Tags: [{ Key: "openship:project", Value: "project" }],
        Outputs: [
          { OutputKey: "Builder", OutputValue: "unique-builder" },
          { OutputKey: "CheckoutBucket", OutputValue: "release-store" },
        ],
      },
    ],
  })).mockImplementationOnce(async () => ({
    Stacks: [{ StackId: "project-store", Tags: [{ Key: "openship:project", Value: "project" }],
      Outputs: [{ OutputKey: "Bucket", OutputValue: "release-store" }] }],
  })).mockImplementationOnce(async () => ({})).mockRejectedValueOnce(
    Object.assign(new Error("Stack does not exist"), { name: "ValidationError" }),
  );
  const jobs = vi
    .spyOn(CodeBuildClient.prototype, "send")
    .mockImplementationOnce(async () => ({ ids: [] }))
    .mockImplementationOnce(async () => ({
      builds: [
        { id: "unique-builder:job", projectName: "unique-builder", buildStatus: "IN_PROGRESS" },
      ],
    }))
    .mockImplementationOnce(async () => ({}))
    .mockImplementationOnce(async () => ({ builds: [{ id: "unique-builder:job", projectName: "unique-builder", buildStatus: "STOPPED" }] }));
  const storage = vi.spyOn(S3Client.prototype, "send")
    .mockImplementationOnce(async () => ({ Versions: [{ Key: source + "checkout.json", VersionId: "checkout-version" }] }))
    .mockImplementationOnce(async () => ({}))
    .mockImplementationOnce(async () => ({}))
    .mockImplementationOnce(async () => ({}));
  await cancelReleaseBuild(options, "project", "deployment", "unique-builder:job");
  expect(storage.mock.calls.filter(([cmd]) => cmd.constructor.name === "ListObjectVersionsCommand")
    .map(([cmd]) => cmd.input)).toEqual([source, source, staging].map(Prefix => ({
      Bucket: "release-store", ExpectedBucketOwner: "123456789012", Prefix,
    })));
  expect(storage.mock.calls[1][0].input).toMatchObject({
    Delete: { Objects: [{ Key: source + "checkout.json", VersionId: "checkout-version" }] },
  });
  expect(jobs.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual([
    "ListBuildsForProjectCommand",
    "BatchGetBuildsCommand",
    "StopBuildCommand",
    "BatchGetBuildsCommand",
  ]);
  expect(cf.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual([
    "DescribeStacksCommand", "DescribeStacksCommand", "DeleteStackCommand", "DescribeStacksCommand",
  ]);
});

it("retains the storage stack when S3 reports a partial deletion", async () => {
  const cf = vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async command => {
    const name = (command.input as { StackName: string }).StackName;
    if (name.endsWith("-site") || name.endsWith("-pages")) {
      throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
    }
    return { Stacks: [{ StackId: name, Tags: [{ Key: "openship:project", Value: "project" }],
      Outputs: [{ OutputKey: "Bucket", OutputValue: "release-store" }] }] };
  });
  const s3 = vi
    .spyOn(S3Client.prototype, "send")
    .mockImplementationOnce(async () => ({
      Versions: [{ Key: "published/object", VersionId: "1" }],
    }))
    .mockImplementationOnce(async () => ({ Errors: [{ Code: "AccessDenied" }] }));
  await expect(removeAwsRelease(options, "project", "static")).rejects.toThrow(
    "every release object",
  );
  expect(s3.mock.lastCall?.[0].input).toMatchObject({
    Bucket: "release-store",
    ExpectedBucketOwner: "123456789012",
  });
  expect(cf.mock.calls.every(([cmd]) => cmd.constructor.name === "DescribeStacksCommand")).toBe(
    true,
  );
});

it("shares one scoped role session and renews it before a long build outlives the credentials", async () => {
  vi.useFakeTimers();
  try {
    const sts = vi.spyOn(STSClient.prototype, "send").mockImplementation(async () => ({
      Credentials: {
        AccessKeyId: "fixture",
        SecretAccessKey: "fixture",
        SessionToken: "fixture",
        Expiration: new Date(Date.now() + 3_600_000),
      },
    }));
    const { config } = awsAccountAccess(options);
    await Promise.all([config.credentials(), config.credentials()]);
    expect(sts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    await Promise.all([config.credentials(), config.credentials()]);
    expect(sts).toHaveBeenCalledTimes(2);
    expect(sts.mock.lastCall?.[0].input).toMatchObject({
      RoleArn: options.roleArn,
      ExternalId: options.externalId,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("finds the cancelled release across shared builder history and leaves concurrent jobs and the builder intact", async () => {
  const { awsReleaseName } = await import("./remove");
  const { releaseVariable } = await import("./project-builder");
  const owner = awsReleaseName(options, "project");
  const builder = owner + "-builder";
  const ids = ["unrelated", "cancelled"].map(id => builder + ":" + id);
  const operations: string[] = [];
  const notFound = Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
  const cf = vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async cmd => {
    const name = "StackName" in cmd.input ? cmd.input.StackName : undefined;
    if (name !== owner && name !== builder) throw notFound;
    return { Stacks: [{ StackId: name, Tags: [{ Key: "openship:project", Value: "project" }],
      Outputs: [{ OutputKey: "Builder", OutputValue: builder }, { OutputKey: "Bucket", OutputValue: "bucket" }] }] };
  });
  vi.spyOn(CodeBuildClient.prototype, "send").mockImplementation(async cmd => {
    const input = cmd.input as { nextToken?: string; ids?: string[]; id?: string };
    if (cmd.constructor.name === "ListBuildsForProjectCommand")
      return input.nextToken ? { ids: [ids[1]] } : { ids: [ids[0]], nextToken: "older" };
    if (cmd.constructor.name === "StopBuildCommand") {
      operations.push(input.id!);
      return {};
    }
    const id = input.ids![0];
    return { builds: [{ id, projectName: builder, buildStatus: operations.includes(id) ? "STOPPED" : "IN_PROGRESS",
      environment: { environmentVariables: [{ name: releaseVariable, value: releaseId(id === ids[0] ? "other" : "target") }] } }] };
  });
  const s3 = vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({}));
  await cancelReleaseBuild(options, "project", "target");
  expect(operations).toEqual([ids[1]]);
  expect(cf.mock.calls.some(([cmd]) => cmd.constructor.name === "DeleteStackCommand")).toBe(false);
  const prefixes = s3.mock.calls.flatMap(([cmd]) => "Prefix" in cmd.input && cmd.input.Prefix ? [cmd.input.Prefix] : []);
  expect(prefixes.filter(prefix => prefix.includes(builder))).toHaveLength(3);
  expect(prefixes.some(prefix => prefix.includes(ids[0]))).toBe(false);
});

it.each(["retain", "wipe", "refused", "interrupted"] as const)("applies Compose storage removal policy %s only on the verified stack", async mode => {
  const { awsReleaseName } = await import("./remove");
  const data = awsReleaseName(options, "project") + "-data";
  const id = "owned-data-id";
  let resources = {
    Files: { Type: "AWS::EFS::FileSystem", DeletionPolicy: "RetainExceptOnCreate" },
    Database: { Type: "AWS::RDS::DBInstance", DeletionPolicy: "Snapshot" },
    Cache: { Type: "AWS::ElastiCache::ReplicationGroup", DeletionPolicy: "Snapshot" },
  };
  if (mode === "interrupted") {
    for (const resource of Object.values(resources)) resource.DeletionPolicy = "Delete";
  }
  let deleted = false;
  let updates = 0;
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async cmd => {
    const { StackName, TemplateBody } = cmd.input as { StackName: string; TemplateBody?: string };
    if (StackName !== data && StackName !== id)
      throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
    if (cmd.constructor.name === "GetTemplateCommand")
      return { TemplateBody: JSON.stringify({ Resources: resources }) };
    if (cmd.constructor.name === "UpdateStackCommand") {
      expect(StackName).toBe(id);
      updates++;
      if (mode === "refused")
        throw Object.assign(new Error("No updates are to be performed"), { name: "ValidationError" });
      resources = JSON.parse(TemplateBody!).Resources;
      return {};
    }
    if (cmd.constructor.name === "DeleteStackCommand") {
      expect(StackName).toBe(id);
      deleted = true;
      return {};
    }
    return { Stacks: [{ StackId: id, StackStatus: deleted ? "DELETE_COMPLETE" : updates ? "UPDATE_COMPLETE" : "CREATE_COMPLETE",
      Tags: [{ Key: "openship:project", Value: "project" }] }] };
  });
  const removing = removeAwsRelease(options, "project", "compose", undefined, undefined, mode === "wipe" || mode === "refused");
  if (mode === "refused") await expect(removing).rejects.toThrow("removal policy");
  else await removing;
  expect(updates).toBe(mode === "retain" ? 0 : 1);
  expect(deleted).toBe(mode !== "refused");
  if (mode === "interrupted") {
    expect(resources.Files.DeletionPolicy).toBe("RetainExceptOnCreate");
    expect(resources.Database.DeletionPolicy).toBe("Snapshot");
    expect(resources.Cache.DeletionPolicy).toBe("Snapshot");
  }
  expect(Object.values(resources).every(r => r.DeletionPolicy === "Delete")).toBe(mode === "wipe");
});
