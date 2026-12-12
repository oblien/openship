import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { CodeBuildClient } from "@aws-sdk/client-codebuild";
import { DescribeImagesCommand, ECRClient } from "@aws-sdk/client-ecr";
import { AppError, isValidEnvKey, safeReleasePath } from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { buildRelease, cancelReleaseBuild, releaseId } from "../aws-release/build";
import { awsReleaseName } from "../aws-release/remove";
import { deleteOwnedStack, ensureStack, readOwnedStack } from "../aws-release/stacks";
import { stackProgress } from "../aws-release/stack-progress";
import { releaseStorage, removeReleaseObjects } from "../aws-release/storage";
import { storageTemplate } from "../aws-release/templates";
import type { ManagedReleaseRequest } from "../managed-release";
import { imageBuildInput, type ImageRecipe } from "./build-input";

function imageStorageTemplate() {
  const storage = storageTemplate(false, "");
  return {
    Resources: {
      ...storage.Resources,
      Repository: {
        Type: "AWS::ECR::Repository",
        Properties: {
          RepositoryName: { Ref: "AWS::StackName" },
          ImageTagMutability: "IMMUTABLE",
          EmptyOnDelete: true,
        },
      },
    },
    Outputs: {
      ...storage.Outputs,
      Repository: { Value: { "Fn::GetAtt": ["Repository", "RepositoryUri"] } },
    },
  };
}

export async function ensureComposeStorage(
  options: AwsAccountOptions,
  projectId: string,
  name: string,
  signal: AbortSignal,
  progress: (message: string) => void,
  client?: CloudFormationClient,
) {
  const { account, config } = awsAccountAccess(options, signal);
  const stacks = client ?? new CloudFormationClient(config);
  const repositoryName = name + "-images";
  try {
    const { Bucket, Repository, LogGroup } = await ensureStack(
      stacks,
      repositoryName,
      projectId,
      imageStorageTemplate(),
      signal,
      {
        deleteOnFailure: true,
        observe: stackProgress(
          stacks,
          options.region,
          progress,
          "preparing private project storage",
        ),
      },
    );
    if (
      !Bucket ||
      !LogGroup ||
      Repository !== `${account}.dkr.ecr.${options.region}.amazonaws.com/${repositoryName}`
    )
      throw new Error("AWS did not return the project's private image store.");
    return { Bucket, Repository, LogGroup };
  } finally {
    if (!client) stacks.destroy();
  }
}

function selectImages(request: ManagedReleaseRequest, release: string) {
  const plan = request.compose;
  if (!plan) throw new Error("The AWS Compose service plan is missing.");
  const images = new Map<string, string>();
  const recipes: ImageRecipe[] = [];
  for (const service of plan.services) {
    if (!["fargate", "schedule", "job"].includes(service.target)) continue;
    const { name, build, dockerfile = "Dockerfile", buildArgs = {} } = service;
    if (!service.rebuild || !build) {
      const image = service.rebuild ? service.image : plan.previousImages?.[name];
      if (typeof image !== "string" || !image.trim())
        throw new AppError(
          `No image is available for ${name}. Include this service in the deployment.`,
          409,
          "MANAGED_RELEASE_CONFIGURATION",
        );
      images.set(name, image);
      request.progress(
        `${service.rebuild ? "Using the configured" : "Reusing the deployed"} image for ${name}`,
      );
      continue;
    }
    if (
      !safeReleasePath(build) ||
      !safeReleasePath(dockerfile) ||
      Object.entries(buildArgs).some(
        ([key, value]) => !isValidEnvKey(key) || typeof value !== "string" || value.includes("\0"),
      )
    )
      throw new AppError(
        `Check the build context, Dockerfile and arguments for ${name}.`,
        400,
        "MANAGED_RELEASE_CONFIGURATION",
      );
    recipes.push({
      name,
      context: build,
      dockerfile,
      args: buildArgs,
      tag: release + "-" + releaseId(name),
    });
  }
  return { images, recipes };
}

// Resolve from ECR directly so the worker cannot substitute a different
// repository or tag by printing its own image reference in the build log.
async function readDigests(
  ecr: ECRClient,
  account: string,
  repositoryName: string,
  recipes: ImageRecipe[],
  signal: AbortSignal,
) {
  const digests = new Map<string, string>();
  for (let offset = 0; offset < recipes.length; offset += 100) {
    const imageIds = recipes.slice(offset, offset + 100).map(({ tag }) => ({ imageTag: tag }));
    const { imageDetails } = await ecr.send(
      new DescribeImagesCommand({
        registryId: account,
        repositoryName,
        imageIds,
      }),
      { abortSignal: signal },
    );
    for (const image of imageDetails ?? []) {
      if (
        image.registryId !== account ||
        image.repositoryName !== repositoryName ||
        !image.imageDigest ||
        !/^sha256:[a-f0-9]{64}$/.test(image.imageDigest)
      )
        throw new Error("AWS returned an unexpected image from ECR.");
      for (const tag of image.imageTags ?? []) digests.set(tag, image.imageDigest);
    }
  }
  return digests;
}

export async function buildComposeImages(
  options: AwsAccountOptions,
  request: ManagedReleaseRequest,
  name: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  signal.throwIfAborted();
  const { projectId, progress } = request;
  const release = releaseId(request.deploymentId);
  const { images, recipes } = selectImages(request, release);
  if (!recipes.length) {
    progress("No Docker images need building. Skipping CodeBuild.");
    return Object.fromEntries(images);
  }
  const { account, config } = awsAccountAccess(options, signal);
  const stacks = new CloudFormationClient(config);
  const builds = new CodeBuildClient(config);
  const logs = new CloudWatchLogsClient({ ...config, maxAttempts: 1 });
  const s3 = releaseStorage(config);
  const ecr = new ECRClient(config);
  const repositoryName = name + "-images";
  const builder = name + "-image-builder";
  try {
    progress(`Preparing private ECR storage for ${recipes.map((r) => r.name).join(", ")}`);
    if (request.recovering || request.previousBuildId) {
      const store = await readOwnedStack(stacks, repositoryName, projectId, signal);
      const project = await readOwnedStack(stacks, builder, projectId, signal);
      if (
        !store ||
        !project?.Outputs?.some((o) => o.OutputKey === "Builder" && o.OutputValue === builder)
      )
        throw new AppError(
          "No owned image builder exists for the interrupted deployment. Redeploy to retry.",
          409,
          "DEPLOYMENT_INTERRUPTED",
        );
    }
    const { Bucket, Repository, LogGroup } = await ensureComposeStorage(
      options,
      projectId,
      name,
      signal,
      progress,
      stacks,
    );
    await buildRelease(
      request,
      stacks,
      builds,
      logs,
      s3,
      Bucket,
      LogGroup,
      release,
      signal,
      builder,
      account,
      {
        repositoryArn: `arn:aws:ecr:${options.region}:${account}:repository/${repositoryName}`,
        archive: (bucket, workspace) => imageBuildInput(bucket, workspace, Repository, recipes),
      },
    );
    const digests = await readDigests(ecr, account, repositoryName, recipes, signal);
    for (const { name, tag } of recipes) {
      const digest = digests.get(tag);
      if (!digest) throw new Error(`ECR did not return the built image for ${name}.`);
      images.set(name, Repository + "@" + digest);
      progress(`Pinned ${name} to ECR image ${digest}`);
    }
    return Object.fromEntries(images);
  } finally {
    ecr.destroy();
    s3.destroy();
    logs.destroy();
    builds.destroy();
    stacks.destroy();
  }
}

export function cancelComposeBuild(
  options: AwsAccountOptions,
  projectId: string,
  deploymentId: string,
  recordedBuildId?: string,
  name = awsReleaseName(options, projectId),
) {
  return cancelReleaseBuild(options, projectId, deploymentId, recordedBuildId, name);
}

/** Called after ECS has stopped using the project's immutable images. */
export async function removeComposeBuilds(
  options: AwsAccountOptions,
  projectId: string,
  name: string,
  signal: AbortSignal,
  progress?: (message: string) => Promise<void>,
) {
  const { account, config } = awsAccountAccess(options, signal);
  const stacks = new CloudFormationClient(config);
  const s3 = releaseStorage(config);
  try {
    await deleteOwnedStack(stacks, name + "-image-builder", projectId, signal, async () =>
      progress?.("Removing the Docker CodeBuild project and its role."),
    );
    await deleteOwnedStack(
      stacks,
      name + "-images",
      projectId,
      signal,
      async () => progress?.("Removing private ECR images, Docker build inputs and logs."),
      async (stack) => {
        const bucket = stack.Outputs?.find((o) => o.OutputKey === "Bucket")?.OutputValue;
        if (bucket) {
          await removeReleaseObjects(s3, bucket, account, "", signal).catch((error) => {
            if (!(error instanceof Error && error.name === "NoSuchBucket")) throw error;
          });
        }
      },
    );
  } finally {
    s3.destroy();
    stacks.destroy();
  }
}
