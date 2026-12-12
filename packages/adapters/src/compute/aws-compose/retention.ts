import { GetTemplateCommand, type CloudFormationClient } from "@aws-sdk/client-cloudformation";
import type { S3Client } from "@aws-sdk/client-s3";
import { deleteOwnedStack, ensureStack, readOwnedStack } from "../aws-release/stacks";
import type { Resource, Template } from "./infra-shared";

function removalPolicy(resource: Resource, wipe: boolean) {
  if (resource.Type === "AWS::EFS::FileSystem") return wipe ? "Delete" : "RetainExceptOnCreate";
  // Aurora snapshots belong to the cluster, never to its writer instance.
  if (resource.Type === "AWS::RDS::DBInstance" && resource.Properties?.DBClusterIdentifier) return;
  if (
    ["AWS::RDS::DBInstance", "AWS::RDS::DBCluster", "AWS::ElastiCache::ReplicationGroup"].includes(
      resource.Type,
    )
  )
    return wipe ? "Delete" : "Snapshot";
}

/** Verify the requested policy on the exact stack that will be removed.
 * A previous removal may have stopped between changing the policy and deleting
 * the stack. A retry without explicit wipe consent restores retention first. */
export async function removeComposeFoundation(
  cf: CloudFormationClient,
  s3: S3Client,
  account: string,
  name: string,
  project: string,
  wipe: boolean,
  signal: AbortSignal,
  progress: (message: string) => Promise<void>,
) {
  const message = wipe
    ? "Removing the private network and persistent data."
    : "Removing the private network and preserving persistent data.";
  await deleteOwnedStack(
    cf,
    name + "-data",
    project,
    signal,
    () => progress(message),
    async (data) => {
      if (data.StackStatus === "ROLLBACK_COMPLETE") return;
      if (
        ![
          "CREATE_COMPLETE",
          "UPDATE_COMPLETE",
          "UPDATE_ROLLBACK_COMPLETE",
          "DELETE_FAILED",
        ].includes(data.StackStatus ?? "")
      )
        throw new Error("Wait for the data stack to stabilize before removing persistent data.");
      const stackId = data.StackId!;
      const readPolicy = async () => {
        const response = await cf.send(
          new GetTemplateCommand({
            StackName: stackId,
            TemplateStage: "Original",
          }),
          { abortSignal: signal },
        );
        if (!response.TemplateBody)
          throw new Error("AWS did not return the project's retention policies.");
        const template: Template = JSON.parse(response.TemplateBody);
        let changed = false;
        for (const resource of Object.values(template.Resources)) {
          const policy = removalPolicy(resource, wipe);
          if (!policy || resource.DeletionPolicy === policy) continue;
          resource.DeletionPolicy = policy;
          changed = true;
        }
        return changed ? template : undefined;
      };
      const template = await readPolicy();
      if (!template) return;
      if (data.StackStatus === "DELETE_FAILED")
        throw new Error(
          "The previous removal policy differs. Review the failed deletion in AWS before retrying.",
        );
      await progress(
        wipe
          ? "Applying the requested data removal policy."
          : "Restoring data retention before deletion.",
      );
      const storage = await readOwnedStack(cf, name + "-images", project, signal);
      const bucket = storage?.Outputs?.find((o) => o.OutputKey === "Bucket")?.OutputValue;
      await ensureStack(cf, stackId, project, template, signal, {
        update: true,
        templateStorage: bucket ? { s3, bucket, account } : undefined,
      });
      if (await readPolicy())
        throw new Error("AWS has not applied the requested data removal policy. Retry deletion.");
    },
  );
}
