import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { GitBuildCheckout } from "@repo/core";

// The controller alone writes the receipt. A resumed deployment can never issue
// a second credential after project code starts, even after the first is erased.
export async function checkoutVersion(
  s3: S3Client,
  bucket: string,
  release: string,
  signal?: AbortSignal,
) {
  try {
    const result = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: `source/${release}/checkout.version`,
      }),
      { abortSignal: signal },
    );
    const version = await result.Body?.transformToString();
    if (!version) throw new Error("The AWS checkout receipt is empty.");
    return version;
  } catch (error) {
    if (error instanceof Error && error.name === "NoSuchKey") return;
    throw error;
  }
}

export async function eraseCheckout(
  s3: S3Client,
  bucket: string,
  release: string,
  version: string,
) {
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: `source/${release}/checkout.json`,
        VersionId: version,
      }),
    );
  } catch (error) {
    if (!(error instanceof Error && ["NoSuchKey", "NoSuchVersion"].includes(error.name)))
      throw error;
  }
}

export async function deliverCheckout(
  s3: S3Client,
  bucket: string,
  release: string,
  resolve: (signal: AbortSignal) => Promise<GitBuildCheckout>,
  signal: AbortSignal,
) {
  const existing = await checkoutVersion(s3, bucket, release, signal);
  if (existing) return existing;
  const source = await resolve(signal);
  const options = { abortSignal: signal };
  const encrypted = { Bucket: bucket, ServerSideEncryption: "AES256" as const };
  const { VersionId } = await s3.send(
    new PutObjectCommand({
      ...encrypted,
      Key: `source/${release}/checkout.json`,
      Body: JSON.stringify(source),
    }),
    options,
  );
  if (!VersionId || VersionId === "null")
    throw new Error("AWS checkout requires versioned release storage.");
  try {
    await s3.send(
      new PutObjectCommand({
        ...encrypted,
        Key: `source/${release}/checkout.version`,
        IfNoneMatch: "*",
        Body: VersionId,
      }),
      options,
    );
    return VersionId;
  } catch (error) {
    // Also covers a lost response to a successful conditional write.
    const winner = await checkoutVersion(s3, bucket, release);
    if (winner === VersionId) return winner;
    await eraseCheckout(s3, bucket, release, VersionId);
    if (winner) return winner;
    throw error;
  }
}
