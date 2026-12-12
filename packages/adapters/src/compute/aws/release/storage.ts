import { DeleteObjectsCommand, ListObjectVersionsCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

/** The controller can reach the regional endpoint before a new bucket's DNS name resolves. */
export function releaseStorage(config: S3ClientConfig) {
  return new S3Client({ ...config, forcePathStyle: true });
}

/** Delete every version under the supplied prefix of the ownership-checked release bucket. */
export async function removeReleaseObjects(s3: S3Client, bucket: string, account: string, prefix: string, signal: AbortSignal, onBatch?: () => Promise<void>) {
  const opts = { abortSignal: signal };
  const owned = { Bucket: bucket, ExpectedBucketOwner: account };
  while (true) {
    await onBatch?.();
    const page = await s3.send(new ListObjectVersionsCommand({ ...owned, Prefix: prefix }), opts);
    const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map(
      ({ Key, VersionId }) => ({ Key, VersionId }),
    );
    if (!objects.length) break;
    if (objects.some(object => !object.Key || !object.Key.startsWith(prefix) || !object.VersionId))
      throw new Error("S3 returned an unexpected object version during release cleanup.");
    const result = await s3.send(
      new DeleteObjectsCommand({ ...owned, Delete: { Objects: objects, Quiet: true } }),
      opts,
    );
    if (result.Errors?.length)
      throw new Error(
        "AWS could not remove every release object. Check S3 permissions and retry.",
      );
  }
}
