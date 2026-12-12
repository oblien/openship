import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { GetObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { expect, it, vi } from "vitest";
import { codeBuildOutput } from "./build-output";
import { releaseStorage } from "./storage";

it("addresses release objects by regional S3 host even when the bucket hostname cannot resolve", async () => {
  const handle = vi.fn(async (_request: { hostname: string; path: string }) => {
    throw new Error("captured");
  });
  const s3 = releaseStorage({
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
    requestHandler: { handle },
  });
  try {
    const object = { Bucket: "new-release-bucket", Key: "staging/release/index.html" };
    await expect(s3.send(new GetObjectCommand(object))).rejects.toThrow("captured");
    await expect(
      s3.send(new CopyObjectCommand({ ...object, CopySource: "new-release-bucket/input" })),
    ).rejects.toThrow("captured");
    expect(handle.mock.calls.map(([request]) => [request.hostname, request.path])).toEqual(
      Array(2).fill([
        "s3.us-east-1.amazonaws.com",
        "/new-release-bucket/staging/release/index.html",
      ]),
    );
  } finally {
    s3.destroy();
  }
});

it("streams only command output, advances past empty pages and reuses the CloudWatch cursor", async () => {
  const client = new CloudWatchLogsClient({ region: "us-east-1" });
  const send = vi
    .spyOn(client, "send")
    .mockImplementationOnce(async () => ({ events: [], nextForwardToken: "first" }))
    .mockImplementationOnce(async () => ({
      events: [
        { message: "[Container] Running command: python3 ..." },
        { message: "[OpenShip] Installing dependencies\n[OpenShip] added 15 packages\n" },
      ],
      nextForwardToken: "second",
    }))
    .mockImplementationOnce(async () => ({ events: [], nextForwardToken: "second" }))
    .mockImplementationOnce(async () => ({
      events: [{ message: "[OpenShip] Build complete" }],
      nextForwardToken: "third",
    }))
    .mockImplementationOnce(async () => ({ events: [], nextForwardToken: "third" }))
    .mockImplementationOnce(async () => ({
      events: [{ message: "[OpenShip] Upload finished" }],
      nextForwardToken: "fourth",
    }))
    .mockImplementationOnce(async () => ({ events: [], nextForwardToken: "fourth" }));
  const log = vi.fn();
  const read = codeBuildOutput(client, "/build", log);
  const source = { groupName: "/build", streamName: "release/job" };
  const signal = new AbortController().signal;
  try {
    await read({ ...source, groupName: "other-project" }, false, signal);
    await read(source, false, signal);
    await read(source, true, signal);
    expect(send.mock.calls.map(([request]) => request.input)).toEqual(
      [undefined, "first", "second", "second", "third", "third", "fourth"].map((nextToken) =>
        expect.objectContaining({
          logGroupName: "/build",
          logStreamName: "release/job",
          startFromHead: true,
          nextToken,
        }),
      ),
    );
    expect(log.mock.calls.flat()).toEqual([
      "Streaming CodeBuild output from CloudWatch",
      "Installing dependencies",
      "added 15 packages",
      "Build complete",
      "Upload finished",
    ]);
  } finally {
    client.destroy();
  }
});

it("keeps publishing available if the role cannot read CloudWatch logs", async () => {
  const client = new CloudWatchLogsClient({ region: "us-east-1" });
  const send = vi
    .spyOn(client, "send")
    .mockRejectedValue(Object.assign(new Error(), { name: "AccessDeniedException" }));
  const log = vi.fn();
  const read = codeBuildOutput(client, "logs", log);
  const location = { groupName: "logs", streamName: "release/job" };
  try {
    await read(location, false, new AbortController().signal);
    await read(location, true, new AbortController().signal);
    expect(send).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("log-events/release$252Fjob"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("logs:GetLogEvents"));
  } finally {
    client.destroy();
  }
});

it("uses the configured log group when CodeBuild reports only a stream name", async () => {
  const client = new CloudWatchLogsClient({ region: "us-east-1" });
  const send = vi.spyOn(client, "send").mockImplementation(async () => ({ events: [{ message: "[OpenShip] Compiling assets" }] }));
  const log = vi.fn();
  const read = codeBuildOutput(client, "project-logs", log);
  const signal = new AbortController().signal;
  try {
    await read({ streamName: "release/job" }, false, signal);
    expect(send.mock.calls[0][0].input).toMatchObject({ logGroupName: "project-logs", logStreamName: "release/job" });
    expect(log).toHaveBeenCalledWith("Compiling assets");
    await read(undefined, true, signal);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("without reporting a stream"));
  } finally {
    client.destroy();
  }
});

it("allows a transient CloudWatch read to recover without a misleading warning", async () => {
  const client = new CloudWatchLogsClient({ region: "us-east-1" });
  const log = vi.fn();
  vi.spyOn(client, "send").mockRejectedValueOnce(new Error("timeout"))
    .mockImplementationOnce(async () => ({ events: [{ message: "[OpenShip] Compiling assets" }] }));
  const read = codeBuildOutput(client, "logs", log);
  const location = { groupName: "logs", streamName: "job" };
  const signal = new AbortController().signal;
  await read(location, false, signal);
  await read(location, false, signal);
  expect(log.mock.calls.flat()).toEqual(["Streaming CodeBuild output from CloudWatch", "Compiling assets"]);
  client.destroy();
});
