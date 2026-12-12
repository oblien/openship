import { createHash } from "node:crypto";
import {
  CreateBucketCommand,
  GetBucketTaggingCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  S3Client,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { AppError, AWS_REGIONS } from "@repo/core";
import type { ManagedBackupStorage } from "../backup/types";
import { awsAccountAccess, type AwsAccountOptions } from "./aws-account";

const ownershipTag = "openship:backup";

function ownershipMarker(identity: string[]) {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function backupSession(bucket: string, account: string) {
  const arn = `arn:aws:s3:::${bucket}`;
  const owned = { Effect: "Allow", Condition: { StringEquals: { "s3:ResourceAccount": account } } };
  return {
    name: "openship-backup",
    policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          ...owned,
          Resource: arn,
          Action: ["s3:ListBucket", "s3:GetBucketTagging", "s3:GetBucketPublicAccessBlock"],
        },
        {
          ...owned,
          Resource: arn + "/*",
          Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
        },
      ],
    }),
  };
}

function ownershipError() {
  return new AppError(
    "OpenShip could not verify ownership of this S3 backup bucket. Check the account, bucket tags and region.",
    409,
    "BACKUP_BUCKET_OWNERSHIP",
  );
}

function privacyError() {
  return new AppError(
    "Enable all four S3 Block Public Access settings on this backup bucket.",
    409,
    "BACKUP_BUCKET_PRIVACY",
  );
}

export function awsBackupStorage(options: AwsAccountOptions): ManagedBackupStorage {
  if (!AWS_REGIONS.some(location => location.id === options.region))
    throw new AppError("Choose an available S3 backup region.", 400, "BACKUP_REGION");
  // Role assumption and verification must use the same AWS endpoints as transfers.
  const backupOptions = { ...options, ignoreConfiguredEndpointUrls: true };
  const { account, config } = awsAccountAccess(backupOptions);
  const { region } = config;

  async function check(bucket: string, access: typeof config, provision: boolean) {
    if (!/^openship-backup-[a-f0-9]{32}$/.test(bucket))
      throw new AppError("Invalid managed S3 backup bucket.", 400, "BACKUP_BUCKET_NAME");
    // The bucket name already binds the workspace and connection. The role's
    // external ID can rotate independently of the stored backups.
    const identity = [account, region, bucket];
    const marker = ownershipMarker(identity);
    const owned = { Bucket: bucket, ExpectedBucketOwner: account };
    const client = new S3Client({ ...access, forcePathStyle: true });
    const tags = () => client.send(new GetBucketTaggingCommand(owned));
    try {
      // S3 may reset ACLs on a repeated CreateBucket in us-east-1. Only an
      // explicit NoSuchBucket allows creation. An untagged bucket also gives 404.
      const { TagSet } = await tags().catch(async (error: unknown) => {
        if (!provision || !(error instanceof Error) || error.name !== "NoSuchBucket") throw error;
        try {
          await client.send(
            new CreateBucketCommand({
              Bucket: bucket,
              CreateBucketConfiguration: {
                ...(region !== "us-east-1" && {
                  LocationConstraint: region as BucketLocationConstraint,
                }),
                Tags: [{ Key: ownershipTag, Value: marker }],
              },
            }),
          );
        } catch (conflict) {
          // A concurrent provisioning attempt can win the create. Recheck its ownership below.
          if (!(conflict instanceof Error) || conflict.name !== "BucketAlreadyOwnedByYou")
            throw conflict;
        }
        return tags();
      });
      const saved = TagSet?.find(tag => tag.Key === ownershipTag)?.Value;
      // Earlier markers are valid only for their exact original external ID.
      if (saved !== marker && saved !== ownershipMarker([backupOptions.externalId, ...identity]))
        throw ownershipError();

      const [{ BucketRegion }, { PublicAccessBlockConfiguration: block }] = await Promise.all([
        client.send(new HeadBucketCommand(owned)),
        client.send(new GetPublicAccessBlockCommand(owned)),
      ]);
      if (BucketRegion !== region) throw ownershipError();
      if (
        !block?.BlockPublicAcls ||
        !block.BlockPublicPolicy ||
        !block.IgnorePublicAcls ||
        !block.RestrictPublicBuckets
      )
        throw privacyError();
    } catch (error) {
      if (error instanceof Error) {
        if (["NoSuchTagSet", "BucketAlreadyExists", "PermanentRedirect"].includes(error.name))
          throw ownershipError();
        if (["AccessDenied", "Forbidden"].includes(error.name))
          throw new AppError(
            "Check the AWS account and update the workspace role to allow S3 backup storage.",
            403,
            "BACKUP_BUCKET_ACCESS",
          );
        if (error.name === "NoSuchPublicAccessBlockConfiguration") throw privacyError();
      }
      throw error;
    } finally {
      client.destroy();
    }
  }

  return {
    endpoint: null,
    region,
    provision: (bucket: string) => check(bucket, config, true),
    // Every credential refresh rechecks the bucket with the same limited
    // session that will sign transfers. A missing bucket cannot be recreated here.
    async credentials(bucket: string) {
      const scoped = awsAccountAccess(backupOptions, undefined, backupSession(bucket, account));
      await check(bucket, scoped.config, false);
      return scoped.config.credentials();
    },
  };
}
