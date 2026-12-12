import "@aws-sdk/signature-v4a";
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  PutKeyCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { ensureStack } from "./stacks";
import { stackProgress } from "./stack-progress";
import { pageCacheStoreTemplate } from "./templates";

export async function ensureReleaseStore(
  stacks: CloudFormationClient,
  name: string,
  projectId: string,
  signal: AbortSignal,
  progress?: (message: string) => void,
) {
  const { StoreArn } = await ensureStack(
    stacks,
    name + "-pages",
    projectId,
    pageCacheStoreTemplate(),
    signal,
    { observe: progress && stackProgress(stacks, await stacks.config.region(), progress, "preparing the CloudFront release store") },
  );
  if (!StoreArn) throw new Error("CloudFront did not return the page cache store ARN.");
  return StoreArn;
}

/** A single conditional key update switches a complete, already staged release. */
export async function writeReleaseKey(
  stacks: CloudFormationClient, storeArn: string, keyName: "release" | "static", value: string,
  signal: AbortSignal, initializeOnly = false,
) {
  const kvs = new CloudFrontKeyValueStoreClient({
    region: "us-east-1",
    credentials: stacks.config.credentials,
  });
  const opts = { abortSignal: signal };
  try {
    const store = { KvsARN: storeArn };
    const key = { ...store, Key: keyName };
    const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand(store), opts);
    if (!ETag) throw new Error("CloudFront did not return the page cache store version.");
    const current = await kvs.send(new GetKeyCommand(key), opts).catch((error) => {
      if (!(error instanceof Error) || error.name !== "ResourceNotFoundException") throw error;
    });
    const written =
      current?.Value === value || (initializeOnly && current?.Value !== undefined)
        ? undefined
        : await kvs.send(new PutKeyCommand({ ...key, Value: value, IfMatch: ETag }), opts);
    return { storeArn, previous: current?.Value, writtenETag: written?.ETag };
  } finally {
    kvs.destroy();
  }
}

export async function stagePageCacheRelease(
  stacks: CloudFormationClient, name: string, projectId: string, release: string, signal: AbortSignal,
  progress?: (message: string) => void,
) {
  const arn = await ensureReleaseStore(stacks, name, projectId, signal, progress);
  progress?.("CloudFront page cache store ready · checking its release key");
  return writeReleaseKey(stacks, arn, "release", release, signal);
}

export async function restorePageCacheRelease(
  stacks: CloudFormationClient,
  receipt: Awaited<ReturnType<typeof stagePageCacheRelease>>,
  signal: AbortSignal,
) {
  if (!receipt.previous || !receipt.writtenETag) return;
  const kvs = new CloudFrontKeyValueStoreClient({
    region: "us-east-1",
    credentials: stacks.config.credentials,
  });
  try {
    // A concurrent publication owns its own generation. Never overwrite it during compensation.
    await kvs.send(
      new PutKeyCommand({
        KvsARN: receipt.storeArn,
        Key: "release",
        Value: receipt.previous,
        IfMatch: receipt.writtenETag,
      }),
      { abortSignal: signal },
    );
  } finally {
    kvs.destroy();
  }
}
