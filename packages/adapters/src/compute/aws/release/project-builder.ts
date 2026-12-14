import { awsBuildMachine } from "@repo/core";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { PutObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { AwsReleaseRequest } from "./index";
import { releaseBuildSpec, releaseBuildInput } from "./buildspec";
import { ensureStack } from "./stacks";
import { stackProgress } from "./stack-progress";
import { restoreJobCache } from "./job-cache";
import {
  BatchGetBuildsCommand,
  ListBuildsForProjectCommand,
  StartBuildCommand,
  type CodeBuildClient,
} from "@aws-sdk/client-codebuild";

/** A Docker builder writes only to its private repository. Its staged recipe
 * contains the selected contexts and their explicit build arguments. */
export interface ImageBuild {
  repositoryArn: string;
  archive(bucket: string, workspace: string): Buffer;
}

/** AWS stamps BuildArn on the role credentials it issues to each CodeBuild worker. */
export function projectBuilderTemplate(bucket: string, logGroup: string, repositoryArn?: string) {
  const arn = "arn:aws:s3:::" + bucket;
  const job = "${codebuild:BuildArn}";
  const policy = (Action: string[], Resource: unknown) => ({ Effect: "Allow", Action, Resource });
  const inputs = ["builder.zip", "checkout.version"];
  if (!repositoryArn) inputs.push("env.json", "cache/*");
  const outputs = repositoryArn
    ? [
        policy(["ecr:GetAuthorizationToken"], "*"),
        policy([
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart",
        ], repositoryArn),
      ]
    : [
        policy(["s3:PutObject"], [
          arn + "/staging/" + job + "/*",
          arn + "/staging/build-cache/jobs/" + job + "/*",
        ]),
      ];
  return {
    Resources: {
      Role: {
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { Service: "codebuild.amazonaws.com" },
                Action: "sts:AssumeRole",
                Condition: {
                  StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
                  ArnEquals: {
                    "aws:SourceArn": {
                      "Fn::Sub":
                        "arn:aws:codebuild:${AWS::Region}:${AWS::AccountId}:project/${AWS::StackName}",
                    },
                  },
                },
              },
            ],
          },
          Policies: [
            {
              PolicyName: "BuildWorkspace",
              PolicyDocument: {
                Version: "2012-10-17",
                Statement: [
                  policy(["logs:CreateLogStream", "logs:PutLogEvents"], {
                    "Fn::Sub":
                      "arn:aws:logs:${AWS::Region}:${AWS::AccountId}:log-group:" +
                      logGroup +
                      ":log-stream:*",
                  }),
                  policy(["s3:GetBucketLocation", "s3:GetBucketAcl"], arn),
                  policy(
                    ["s3:GetObject"],
                    inputs.map((key) => arn + "/source/" + job + "/" + key),
                  ),
                  policy(
                    ["s3:GetObjectVersion", "s3:DeleteObjectVersion"],
                    arn + "/source/" + job + "/checkout.json",
                  ),
                  ...outputs,
                ],
              },
            },
          ],
        },
      },
      Builder: {
        Type: "AWS::CodeBuild::Project",
        Properties: {
          Name: { Ref: "AWS::StackName" },
          ServiceRole: { "Fn::GetAtt": ["Role", "Arn"] },
          TimeoutInMinutes: 45,
          QueuedTimeoutInMinutes: 30,
          Artifacts: { Type: "NO_ARTIFACTS" },
          LogsConfig: { CloudWatchLogs: { Status: "ENABLED", GroupName: logGroup } },
          Source: {
            Type: "NO_SOURCE",
            BuildSpec: JSON.stringify({
              version: "0.2",
              phases: {
                build: { commands: ["echo 'Start this build from OpenShip' >&2", "exit 1"] },
              },
            }),
          },
          Environment: {
            Type: "LINUX_CONTAINER",
            ComputeType: "BUILD_GENERAL1_SMALL",
            Image: "aws/codebuild/standard:7.0",
            // Only the isolated Docker project needs daemon access.
            PrivilegedMode: !!repositoryArn,
          },
        },
      },
    },
    Outputs: { Builder: { Value: { Ref: "Builder" } } },
  };
}

export const releaseVariable = "OPENSHIP_DEPLOYMENT_RELEASE";

/** Discover a job accepted before its ID reached OpenShip, including older pages. */
export async function findProjectJob(
  client: CodeBuildClient,
  project: string,
  release: string,
  signal: AbortSignal,
  recordedId?: string,
) {
  const opts = { abortSignal: signal };
  const match = async (ids: string[]) => {
    if (!ids.length) return;
    const { builds } = await client.send(new BatchGetBuildsCommand({ ids }), opts);
    return builds?.find(
      (job) =>
        job.id?.startsWith(project + ":") &&
        job.projectName === project &&
        job.environment?.environmentVariables?.some(
          (v) => v.name === releaseVariable && v.value === release,
        ),
    );
  };
  if (recordedId) return recordedId.startsWith(project + ":") ? match([recordedId]) : undefined;
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new ListBuildsForProjectCommand({ projectName: project, nextToken }),
      opts,
    );
    const job = await match(page.ids ?? []);
    if (job) return job;
    nextToken = page.nextToken;
  } while (nextToken);
}

export async function startProjectJob({
  request,
  stacks,
  builds,
  s3,
  projectBuilder,
  projectId,
  bucket,
  logGroup,
  cachePrefix,
  release,
  region,
  signal,
  images,
}: {
  request: AwsReleaseRequest;
  stacks: CloudFormationClient;
  builds: CodeBuildClient;
  s3: S3Client;
  projectBuilder: string;
  projectId: string;
  bucket: string;
  logGroup: string;
  cachePrefix?: string;
  release: string;
  region: string;
  signal: AbortSignal;
  images?: ImageBuild;
}) {
  const { instructions, progress } = request;
  const opts = { abortSignal: signal };
  const machine = awsBuildMachine(instructions.buildSize, instructions.kind);
  progress(
    `Preparing the CodeBuild job · ${machine.name} · ${machine.vcpus} vCPUs · ${machine.memoryGiB} GiB RAM · ${machine.diskGB} GB disk`,
  );
  const started = performance.now();
  const prepared = await ensureStack(
    stacks,
    projectBuilder,
    projectId,
    projectBuilderTemplate(bucket, logGroup, images?.repositoryArn),
    signal,
    {
      deleteOnFailure: true,
      observe: stackProgress(stacks, region, progress, "preparing the shared CodeBuild project"),
    },
  ).finally(() =>
    request.onPhaseMeasured?.("builderSetup", Math.round(performance.now() - started)),
  );
  if (prepared.Builder !== projectBuilder)
    throw new Error("AWS returned an unexpected CodeBuild project.");
  // A durable claim makes the common path a single StartBuild. After a lost acknowledgement
  // search this project's jobs for the exact release, even beyond AWS's idempotency window.
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `source/${release}/build-start`,
        Body: release,
        IfNoneMatch: "*",
      }),
      opts,
    );
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "PreconditionFailed") throw error;
    const recovered = await findProjectJob(builds, projectBuilder, release, signal);
    if (recovered?.id) return recovered.id;
  }
  signal.throwIfAborted();
  progress("Submitting the job to the project’s CodeBuild builder");
  const node = instructions.kind === "node";
  const start = await builds.send(
    new StartBuildCommand({
      projectName: projectBuilder,
      idempotencyToken: release,
      buildspecOverride: releaseBuildSpec(bucket, images ? "compose" : instructions.kind),
      environmentTypeOverride: node ? "ARM_CONTAINER" : "LINUX_CONTAINER",
      imageOverride: node
        ? "aws/codebuild/amazonlinux-aarch64-standard:3.0"
        : "aws/codebuild/standard:7.0",
      computeTypeOverride: machine.computeType,
      environmentVariablesOverride: [
        { name: releaseVariable, value: release },
        ...(cachePrefix ? [{ name: "OPENSHIP_CHECKOUT_DIR", value: "/tmp/openship-source" }] : []),
      ],
    }),
    { abortSignal: AbortSignal.timeout(90_000) },
  );
  const buildId = start.build?.id;
  if (!buildId?.startsWith(projectBuilder + ":"))
    throw new Error("AWS did not return a job ID for the project builder.");
  return buildId;
}

export async function stageProjectJob(
  s3: S3Client,
  bucket: string,
  request: AwsReleaseRequest,
  release: string,
  workspace: string,
  cachePrefix: string | undefined,
  signal: AbortSignal,
  images?: ImageBuild,
) {
  const { instructions, progress } = request;
  const opts = { abortSignal: signal };
  // The recipe is the last object staged. A restart after its upload can resume
  // without replacing the worker's private environment or its cache snapshot.
  const key = `source/${workspace}/builder.zip`;
  const recipeReady = await s3
    .send(new HeadObjectCommand({ Bucket: bucket, Key: key }), opts)
    .catch((error) => {
      if (!(error instanceof Error) || !["NotFound", "NoSuchKey"].includes(error.name)) throw error;
    });
  if (recipeReady) return;
  progress("Staging the build configuration in the job’s private S3 workspace");
  const input = images
    ? { key, archive: images.archive(bucket, workspace) }
    : releaseBuildInput(bucket, release, instructions, !!cachePrefix, workspace);
  const snapshot = cachePrefix
    ? await restoreJobCache(
        s3,
        bucket,
        cachePrefix,
        workspace,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      ).catch(() => {
        // diagnostics-ignore: A cache miss starts a cold build and is announced in its progress stream.
        signal.throwIfAborted();
        progress("Starting with a cold build cache");
      })
    : undefined;
  const stage = (
    key: string,
    body: string | Buffer,
    type: string,
    metadata?: Record<string, string>,
  ) =>
    s3
      .send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: type,
          Metadata: metadata,
          ServerSideEncryption: "AES256",
          IfNoneMatch: "*",
        }),
        opts,
      )
      .catch((error) => {
        if (!(error instanceof Error) || error.name !== "PreconditionFailed") throw error;
      });
  if (!images)
    await stage(`source/${workspace}/env.json`, JSON.stringify(request.buildEnv), "application/json");
  await stage(input.key, input.archive, "application/zip", snapshot ? { snapshot } : undefined);
}
