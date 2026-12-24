import { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { restoreJobCache, saveJobCache } from "./job-cache";

describe("shared builder cache isolation", () => {
  const key = "a".repeat(64) + ".zip";
  const bucket = "test-bucket";
  const scope = "staging/build-cache/scope";
  const job = "arn:aws:codebuild:us-east-1:123456789012:build/test:job";
  const signal = new AbortController().signal;
  it("restores the pinned snapshot into the private workspace and conditionally promotes that job’s output", async () => {
    const s3 = new S3Client({});
    const send = vi
      .spyOn(s3, "send")
      .mockImplementationOnce(async () => ({
        Metadata: { signature: key },
        ETag: '"previous"',
      }))
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => ({
        Contents: [
          { Key: "staging/build-cache/jobs/" + job + "/" + key, ETag: '"candidate"', Size: 12 },
        ],
      }))
      .mockImplementationOnce(async () => ({ Metadata: { snapshot: '"previous"' } }))
      .mockImplementationOnce(async () => ({}));
    await restoreJobCache(s3, bucket, scope, job, signal);
    await saveJobCache(s3, bucket, scope, job, signal);
    expect(send.mock.calls[1][0].input).toMatchObject({
      Key: "source/" + job + "/cache/" + key,
      CopySourceIfMatch: '"previous"',
    });
    expect(send.mock.calls[4][0].input).toMatchObject({
      Key: scope + "/snapshot.zip",
      Metadata: { signature: key },
      IfMatch: '"previous"',
      CopySourceIfMatch: '"candidate"',
    });
    s3.destroy();
  });
  it("ignores malformed output and never publishes an arbitrary key chosen by a job", async () => {
    const s3 = new S3Client({});
    const send = vi.spyOn(s3, "send").mockImplementationOnce(async () => ({
      Contents: [
        {
          Key: "staging/build-cache/jobs/" + job + "/../../other.zip",
          ETag: '"invalid"',
          Size: 1,
        },
      ],
    }));
    await saveJobCache(s3, bucket, scope, job, signal);
    expect(send).toHaveBeenCalledTimes(1);
    s3.destroy();
  });
});
