import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { stagePageCacheRelease } from "./page-cache-store";

afterEach(() => vi.restoreAllMocks());

it("signs real key-value store requests with regional session credentials and a conditional write", async () => {
  const arn =
    "arn:aws:cloudfront::123456789012:key-value-store/00000000-0000-4000-8000-000000000001";
  const stacks = new CloudFormationClient({
    region: "us-east-1",
    credentials: {
      accessKeyId: "fixture",
      secretAccessKey: "fixture",
      sessionToken: "session",
    },
  });
  vi.spyOn(stacks, "send").mockImplementation(async () => ({
    Stacks: [
      {
        StackId: "owned",
        StackStatus: "CREATE_COMPLETE",
        Tags: [{ Key: "openship:project", Value: "project" }],
        Outputs: [{ OutputKey: "StoreArn", OutputValue: arn }],
      },
    ],
  }));
  const http = vi.spyOn(NodeHttpHandler.prototype, "handle").mockImplementation(async (request) => {
    expect(request.headers.authorization).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
    expect(request.headers["x-amz-security-token"]).toBe("session");
    const read = request.path.endsWith("/keys/release") && request.method === "GET";
    if (request.method === "PUT") expect(request.headers["if-match"]).toBe("before");
    return {
      response: {
        statusCode: 200,
        headers: { etag: request.method === "PUT" ? "after" : "before" },
        body: Readable.from([Buffer.from(read ? '{"Value":"previous"}' : "{}")]),
      },
    };
  });
  try {
    const receipt = await stagePageCacheRelease(
      stacks,
      "app",
      "project",
      "next",
      new AbortController().signal,
    );
    expect(receipt).toEqual({ storeArn: arn, previous: "previous", writtenETag: "after" });
    expect(http).toHaveBeenCalledTimes(3);
  } finally {
    stacks.destroy();
  }
});
