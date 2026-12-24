import {
  CopyObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";

const archive = /^[a-f0-9]{64}\.zip$/;
const source = (bucket: string, key: string) =>
  bucket + "/" + key.split("/").map(encodeURIComponent).join("/");
export const jobCacheOutput = (job: string) => "staging/build-cache/jobs/" + job;

/** S3 copies the cache. Workers can only read their own copy and write their own candidate. */
export async function restoreJobCache(
  s3: S3Client,
  bucket: string,
  scope: string,
  job: string,
  signal: AbortSignal,
) {
  const opts = { abortSignal: signal };
  const shared = scope + "/snapshot.zip";
  const snapshot = await s3
    .send(new HeadObjectCommand({ Bucket: bucket, Key: shared }), opts)
    .catch((error) => {
      if (!(error instanceof Error) || !["NotFound", "NoSuchKey"].includes(error.name)) throw error;
    });
  if (!snapshot) return;
  const signature = snapshot.Metadata?.signature;
  if (!snapshot.ETag || !signature || !archive.test(signature)) return snapshot.ETag;
  await s3.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: `source/${job}/cache/${signature}`,
      CopySource: source(bucket, shared),
      CopySourceIfMatch: snapshot.ETag,
      IfNoneMatch: "*",
    }),
    opts,
  );
  return snapshot.ETag;
}

export async function saveJobCache(
  s3: S3Client,
  bucket: string,
  scope: string,
  job: string,
  signal: AbortSignal,
) {
  const opts = { abortSignal: signal };
  const prefix = jobCacheOutput(job) + "/";
  const page = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 2 }),
    opts,
  );
  const object = page.Contents?.[0];
  const key = object?.Key?.startsWith(prefix) ? object.Key.slice(prefix.length) : undefined;
  if (
    page.IsTruncated ||
    page.Contents?.length !== 1 ||
    !key ||
    !archive.test(key) ||
    !object?.ETag ||
    object.Size === undefined ||
    object.Size > 285212672
  )
    return;
  const recipe = await s3
    .send(new HeadObjectCommand({ Bucket: bucket, Key: `source/${job}/builder.zip` }), opts)
    .catch((error) => {
      if (!(error instanceof Error) || !["NotFound", "NoSuchKey"].includes(error.name)) throw error;
    });
  await s3.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: scope + "/snapshot.zip",
      MetadataDirective: "REPLACE",
      Metadata: { signature: key },
      CopySource: source(bucket, prefix + key),
      CopySourceIfMatch: object.ETag,
      ...(recipe?.Metadata?.snapshot
        ? { IfMatch: recipe.Metadata.snapshot }
        : { IfNoneMatch: "*" }),
    }),
    opts,
  );
}
