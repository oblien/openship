import { S3Client, type CreateBucketCommandInput, type Tag } from "@aws-sdk/client-s3";
import { STSClient, type AssumeRoleCommandInput } from "@aws-sdk/client-sts";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { awsBackupStorage } from "./aws-backup";

const bucket = "openship-backup-" + "a".repeat(32);
const account = "123456789012";
const options = {
  roleArn: `arn:aws:iam::${account}:role/backups`,
  region: "us-east-1",
  externalId: "workspace",
};

function s3Error(name: string) {
  return Object.assign(new Error(name), { name });
}

function mockBucket(region = options.region) {
  const state = {
    tags: undefined as Tag[] | undefined,
    region,
    race: false,
    block: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
  };
  const send = vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command) => {
    const input = command.input as CreateBucketCommandInput;
    if (command.constructor.name === "CreateBucketCommand") {
      state.tags = input.CreateBucketConfiguration?.Tags;
      if (state.race) throw s3Error("BucketAlreadyOwnedByYou");
      return {};
    }
    expect(input).toEqual({ Bucket: bucket, ExpectedBucketOwner: account });
    switch (command.constructor.name) {
      case "GetBucketTaggingCommand":
        if (!state.tags) throw s3Error("NoSuchBucket");
        return { TagSet: state.tags };
      case "HeadBucketCommand":
        return { BucketRegion: state.region };
      case "GetPublicAccessBlockCommand":
        return { PublicAccessBlockConfiguration: state.block };
      default:
        throw new Error(`Unexpected ${command.constructor.name}`);
    }
  });
  return { state, send };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("rejects unsupported storage regions before assuming a role", () => {
  expect(() => awsBackupStorage({ ...options, region: "us-fake-1" })).toThrow(/region/);
});

it.each(["us-east-1", "eu-west-1"])(
  "tags a private S3 bucket at creation in %s and reuses it",
  async (region) => {
    const { send } = mockBucket(region);
    const storage = awsBackupStorage({ ...options, region });
    expect(storage.region).toBe(region);
    expect(storage.endpoint).toBeNull();
    await storage.provision(bucket);
    await storage.provision(bucket);
    const creates = send.mock.calls.filter(
      ([command]) => command.constructor.name === "CreateBucketCommand",
    );
    expect(creates).toHaveLength(1);
    expect(creates[0][0].input).toEqual({
      Bucket: bucket,
      CreateBucketConfiguration: {
        ...(region === "us-east-1" ? {} : { LocationConstraint: region }),
        Tags: [{
          Key: "openship:backup",
          Value: createHash("sha256").update(JSON.stringify([account, region, bucket])).digest("hex"),
        }],
      },
    });
  },
);

it("rechecks ownership when another provisioner creates the same bucket first", async () => {
  const { state, send } = mockBucket();
  state.race = true;
  await awsBackupStorage(options).provision(bucket);
  expect(send.mock.calls.map(([command]) => command.constructor.name)).toEqual([
    "GetBucketTaggingCommand",
    "CreateBucketCommand",
    "GetBucketTaggingCommand",
    "HeadBucketCommand",
    "GetPublicAccessBlockCommand",
  ]);
});

it.each(["NoSuchTagSet", "AccessDenied", "PermanentRedirect", "TimeoutError"])(
  "never claims an existing or inaccessible bucket on %s",
  async (name) => {
    const { send } = mockBucket();
    send.mockRejectedValueOnce(s3Error(name));
    await expect(awsBackupStorage(options).provision(bucket)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it("ignores SDK endpoint overrides during provisioning and refresh after external ID rotation", async () => {
  vi.stubEnv("AWS_ENDPOINT_URL_S3", "https://storage.invalid");
  vi.stubEnv("AWS_ENDPOINT_URL_STS", "https://identity.invalid");
  const source = { accessKeyId: "fixture", secretAccessKey: "fixture" };
  const externalIds: (string | null)[] = [];
  let tag: string | undefined;
  const reply = (xml: string, statusCode = 200) => ({
    response: {
      statusCode,
      headers: { "x-amz-bucket-region": options.region },
      body: Readable.from([Buffer.from(xml)]),
    },
  });
  vi.spyOn(NodeHttpHandler.prototype, "handle").mockImplementation(async request => {
    if (request.method === "POST") {
      expect(request.hostname).toBe("sts.us-east-1.amazonaws.com");
      externalIds.push(new URLSearchParams(request.body).get("ExternalId"));
      return reply(`<AssumeRoleResponse><AssumeRoleResult><Credentials>
        <AccessKeyId>key</AccessKeyId><SecretAccessKey>secret</SecretAccessKey>
        <SessionToken>session</SessionToken>
      </Credentials></AssumeRoleResult></AssumeRoleResponse>`);
    }
    expect(request.hostname).toBe("s3.us-east-1.amazonaws.com");
    expect(request.headers["x-amz-security-token"]).toBe("session");
    expect(request.path).toBe(`/${bucket}/`);
    if (request.method === "PUT") {
      expect(request.body).not.toContain("LocationConstraint");
      tag = request.body.match(/<Tag>.*?<\/Tag>/)?.[0];
      return reply("");
    }
    if (request.method === "HEAD") return reply("");
    if (request.query?.tagging !== undefined) {
      if (!tag) return reply("<Error><Code>NoSuchBucket</Code></Error>", 404);
      return reply(`<Tagging><TagSet>${tag}</TagSet></Tagging>`);
    }
    return reply(`<PublicAccessBlockConfiguration>
      <BlockPublicAcls>true</BlockPublicAcls><BlockPublicPolicy>true</BlockPublicPolicy>
      <IgnorePublicAcls>true</IgnorePublicAcls><RestrictPublicBuckets>true</RestrictPublicBuckets>
    </PublicAccessBlockConfiguration>`);
  });
  await awsBackupStorage({ ...options, source }).provision(bucket);
  const rotated = awsBackupStorage({ ...options, source, externalId: "rotated" });
  await expect(rotated.credentials(bucket)).resolves.toMatchObject({ sessionToken: "session" });
  expect(externalIds).toEqual([options.externalId, "rotated"]);
});

it("accepts an earlier marker only with its original external ID", async () => {
  const { state } = mockBucket();
  const legacy = createHash("sha256")
    .update(JSON.stringify([options.externalId, account, options.region, bucket]))
    .digest("hex");
  state.tags = [{ Key: "openship:backup", Value: legacy }];
  await awsBackupStorage(options).provision(bucket);
  await expect(
    awsBackupStorage({ ...options, externalId: "other" }).provision(bucket),
  ).rejects.toMatchObject({ code: "BACKUP_BUCKET_OWNERSHIP" });
});

it("refuses a mismatched bucket marker, changed region or disabled public access protection", async () => {
  const { state } = mockBucket();
  const storage = awsBackupStorage(options);
  await storage.provision(bucket);
  const saved = state.tags;
  state.tags = [{ Key: "openship:backup", Value: "0".repeat(64) }];
  await expect(storage.provision(bucket)).rejects.toMatchObject({ code: "BACKUP_BUCKET_OWNERSHIP" });
  state.tags = saved;
  state.region = "us-west-2";
  await expect(storage.provision(bucket)).rejects.toMatchObject({
    code: "BACKUP_BUCKET_OWNERSHIP",
  });
  state.region = options.region;
  state.block.IgnorePublicAcls = false;
  await expect(storage.credentials(bucket)).rejects.toMatchObject({
    code: "BACKUP_BUCKET_PRIVACY",
  });
});

it("returns refreshable role credentials scoped to the exact backup bucket and account", async () => {
  const { state } = mockBucket();
  const expiration = new Date(Date.now() + 3_600_000);
  const sts = vi.spyOn(STSClient.prototype, "send").mockImplementation(async () => ({
    Credentials: {
      AccessKeyId: "key",
      SecretAccessKey: "secret",
      SessionToken: "session",
      Expiration: expiration,
    },
  }));
  const storage = awsBackupStorage(options);
  await storage.provision(bucket);
  await expect(storage.credentials(bucket)).resolves.toEqual({
    accessKeyId: "key",
    secretAccessKey: "secret",
    sessionToken: "session",
    expiration,
  });
  const input = sts.mock.calls[0][0].input as AssumeRoleCommandInput;
  expect(input).toMatchObject({
    RoleArn: options.roleArn,
    ExternalId: options.externalId,
    RoleSessionName: "openship-backup",
  });
  const scope = { Effect: "Allow", Condition: { StringEquals: { "s3:ResourceAccount": account } } };
  expect(JSON.parse(input.Policy!).Statement).toEqual([
    {
      ...scope,
      Resource: `arn:aws:s3:::${bucket}`,
      Action: ["s3:ListBucket", "s3:GetBucketTagging", "s3:GetBucketPublicAccessBlock"],
    },
    {
      ...scope,
      Resource: `arn:aws:s3:::${bucket}/*`,
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
    },
  ]);
  state.tags = [];
  await expect(storage.credentials(bucket)).rejects.toMatchObject({
    code: "BACKUP_BUCKET_OWNERSHIP",
  });
});

it("cannot issue credentials for an arbitrary bucket or recreate a missing bucket on refresh", async () => {
  const { send } = mockBucket();
  const storage = awsBackupStorage(options);
  await expect(storage.credentials("openship-backup-*")).rejects.toMatchObject({
    code: "BACKUP_BUCKET_NAME",
  });
  expect(send).not.toHaveBeenCalled();
  await expect(storage.credentials(bucket)).rejects.toMatchObject({ name: "NoSuchBucket" });
  expect(send).toHaveBeenCalledTimes(1);
});
