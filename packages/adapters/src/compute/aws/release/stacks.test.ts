import { afterEach, expect, it, vi } from "vitest";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { S3Client } from "@aws-sdk/client-s3";
import { ensureStack } from "./stacks";

const region = "us-east-1";
const account = "123456789012";
const signal = new AbortController().signal;
const large = { Description: "é".repeat(26_000) };
const small = { Description: "small" };

afterEach(() => vi.restoreAllMocks());

function fixture(existing: boolean) {
  const stacks = new CloudFormationClient({ region });
  const s3 = new S3Client({ region });
  const storage = { s3, account, bucket: "owned" };
  const objects = vi.spyOn(s3, "send").mockImplementation(async () => ({ VersionId: "v+1" }));
  const cf = vi.spyOn(stacks, "send").mockImplementation(async (cmd) => {
    if (cmd.constructor.name === "DescribeStacksCommand") {
      if (!existing)
        throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
      return {
        Stacks: [
          {
            StackId: "owned-stack",
            StackStatus: "CREATE_COMPLETE",
            Tags: [{ Key: "openship:project", Value: "project" }],
          },
        ],
      };
    }
    existing = true;
    return { StackId: "owned-stack" };
  });
  return {
    stacks,
    storage,
    objects,
    cf,
    close() {
      stacks.destroy();
      s3.destroy();
    },
  };
}

it.each([true, false])(
  "stages large UTF-8 templates by version, including prepared updates (existing %s)",
  async (existing) => {
    const f = fixture(existing);
    try {
      await ensureStack(f.stacks, "test", "project", existing ? small : large, signal, {
        update: true,
        templateStorage: f.storage,
        prepareUpdate: async () => large,
      });
      const mutation = f.cf.mock.calls[1][0];
      expect(mutation.constructor.name).toBe(
        existing ? "UpdateStackCommand" : "CreateStackCommand",
      );
      const put = f.objects.mock.calls[0][0];
      expect(put.constructor.name).toBe("PutObjectCommand");
      expect(put.input).toMatchObject({
        Bucket: "owned",
        ExpectedBucketOwner: account,
        IfNoneMatch: "*",
        ServerSideEncryption: "AES256",
        Key: expect.stringMatching(/^staging\/cloudformation\/[a-f0-9-]+\.json$/),
        Body: JSON.stringify(large),
      });
      const key = (put.input as { Key: string }).Key;
      expect(mutation.input).not.toHaveProperty("TemplateBody");
      expect(mutation.input).toHaveProperty(
        "TemplateURL",
        `https://s3.${region}.amazonaws.com/owned/${key}?versionId=v%2B1`,
      );
      expect(f.objects.mock.calls[1][0].constructor.name).toBe("DeleteObjectCommand");
      expect(f.objects.mock.calls[1][0].input).toEqual({
        Bucket: "owned",
        Key: key,
        ExpectedBucketOwner: account,
        VersionId: "v+1",
      });
      expect(f.objects.mock.invocationCallOrder[1]).toBeGreaterThan(
        f.cf.mock.invocationCallOrder[2],
      );
    } finally {
      f.close();
    }
  },
);

it("keeps small templates inline and rejects oversized templates before uploading", async () => {
  const f = fixture(true);
  const submit = (template: object) =>
    ensureStack(f.stacks, "test", "project", template, signal, {
      update: true,
      templateStorage: f.storage,
    });
  try {
    await submit(small);
    expect(f.cf.mock.calls[1][0].input).toHaveProperty("TemplateBody", JSON.stringify(small));
    await expect(submit({ text: "x".repeat(1024 * 1024) })).rejects.toThrow("1 MiB");
    expect(f.objects).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("recreates a failed stack after its previous ID finishes deleting", async () => {
  const f = fixture(false);
  const previous = (StackStatus: string) => ({
    Stacks: [
      { StackId: "old-id", StackStatus, Tags: [{ Key: "openship:project", Value: "project" }] },
    ],
  });
  f.cf
    .mockImplementationOnce(async () => previous("DELETE_IN_PROGRESS"))
    .mockImplementationOnce(async () => previous("DELETE_COMPLETE"));
  try {
    await ensureStack(f.stacks, "test", "project", small, signal, {
      update: true,
      deleteOnFailure: true,
    });
    expect(f.cf.mock.calls[1][0].input).toMatchObject({ StackName: "old-id" });
    expect(f.cf.mock.calls[2][0].input).toMatchObject({ StackName: "test" });
    expect(f.cf.mock.calls[3][0].constructor.name).toBe("CreateStackCommand");
  } finally {
    f.close();
  }
});

it.each(["ValidationError", "TimeoutError"])(
  "handles the staged version after a %s",
  async (name) => {
    const f = fixture(true);
    const reject = Object.assign(new Error("stack request failed"), { name });
    const send = f.cf.getMockImplementation()!;
    f.cf.mockImplementationOnce(send).mockImplementationOnce(async () => {
      throw reject;
    });
    try {
      await expect(
        ensureStack(f.stacks, "test", "project", large, signal, {
          update: true,
          templateStorage: f.storage,
        }),
      ).rejects.toBe(reject);
      const deleted = f.objects.mock.calls.filter(
        ([cmd]) => cmd.constructor.name === "DeleteObjectCommand",
      );
      expect(deleted).toHaveLength(name === "ValidationError" ? 1 : 0);
    } finally {
      f.close();
    }
  },
);

it("prepares private storage only when the final template exceeds the inline limit", async () => {
  const f = fixture(true);
  const storage = vi.fn(async () => f.storage);
  try {
    await ensureStack(f.stacks, "test", "project", small, signal, {
      update: true, templateStorage: storage,
    });
    expect(storage).not.toHaveBeenCalled();
    await ensureStack(f.stacks, "test", "project", small, signal, {
      update: true, templateStorage: storage, prepareUpdate: async () => large,
    });
    expect(storage).toHaveBeenCalledOnce();
  } finally {
    f.close();
  }
});
