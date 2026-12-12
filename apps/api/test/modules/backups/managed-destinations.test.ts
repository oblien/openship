import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { resolveDestination } from "@repo/adapters";
import { db, eq, repos, schema } from "@repo/db";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { providerDependencies } from "@repo/platform/engine/modules/compute/provider.operations";
import {
  writeCredentialSecrets,
  readCredentialSecrets,
  deleteCredential,
  updateCredential,
} from "@repo/platform/engine/modules/credentials/credential.service";
import {
  createDestination,
  deleteDestination,
  preflightDestination,
  preflightDraft,
  updateDestination,
} from "@repo/platform/engine/modules/backup-destinations/destination.service";
import { toAdapterRow } from "@repo/platform/engine/modules/backup-destinations/hydrate-server";
import { seedOrg } from "../../helpers/seed";

// Exercise the real migrated database, account resolution, S3 adapter and SDK
// credential callback. Only the cloud control and data planes are simulated.
const cloud = vi.hoisted(() => ({
  provision: vi.fn<(bucket: string) => Promise<void>>(),
  credentials: vi.fn(async (_bucket: string) => ({
    accessKeyId: "temporary-key",
    secretAccessKey: "temporary-secret",
    sessionToken: "temporary-token",
    expiration: new Date(Date.now() + 3600000),
  })),
}));
vi.mock("@repo/adapters/compute", async (original) => ({
  ...(await original<object>()),
  awsBackupStorage: ({ region }: { region: string }) => ({ ...cloud, endpoint: null, region }),
}));
vi.mock("@repo/platform/engine/modules/backup-destinations/cloudflare/r2", () => ({
  checkCloudflareR2Access: vi.fn(async () => {}),
  cloudflareBackupStorage: (accountId: string, token: string) => ({
    ...cloud,
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    region: "auto",
    credentials:
      token === "list-only"
        ? async () => {
            throw new Error("Session denied");
          }
        : cloud.credentials,
  }),
}));
vi.mock("@repo/platform/engine/modules/credentials/account-identity", async (original) => ({
  ...(await original<object>()),
  cloudflareUserEmail: async () => undefined,
}));

const objects = new Map<string, string>();
let failRead = false;
beforeEach(() => {
  vi.clearAllMocks();
  objects.clear();
  failRead = false;
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async function (this: S3Client, cmd) {
    const session = await this.config.credentials();
    expect(session.sessionToken).toBe("temporary-token");
    expect(this.config.forcePathStyle).toBe(true);
    if (cmd instanceof PutObjectCommand) {
      objects.set(cmd.input.Key!, String(cmd.input.Body));
      return { ETag: "etag" };
    }
    if (cmd instanceof GetObjectCommand) {
      if (failRead) throw new Error("Read denied");
      const body = objects.get(cmd.input.Key!)!;
      return { Body: Readable.from([body]) };
    }
    if (cmd instanceof DeleteObjectCommand) {
      objects.delete(cmd.input.Key!);
      return {};
    }
    throw new Error("Unexpected storage operation");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture(provider: "aws" | "cloudflare") {
  const { userId, organizationId } = await seedOrg();
  const credentialId = "cred-" + organizationId;
  const aws = provider === "aws";
  await db.insert(schema.credential).values({
    id: credentialId,
    organizationId,
    provider: aws ? "aws-compute" : "cloudflare",
    name: "Storage",
    status: "active",
    publicFields: aws
      ? { roleArn: "arn:aws:iam::123456789012:role/OpenShip", defaultRegion: "eu-west-1" }
      : { accountId: "a".repeat(32), manageWorkers: "off", manageDns: "off", verifyR2: "on" },
    secretsEnc: writeCredentialSecrets(
      aws
        ? { accessKeyId: "source-key", secretAccessKey: "source-secret" }
        : { apiToken: "source-secret" },
    ),
  });
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const input = {
    name: "Nightly backups",
    kind: "s3_compatible" as const,
    managed: { provider, credentialId },
  };
  return { ctx, input, credentialId, organizationId };
}

it.each(["aws", "cloudflare"] as const)(
  "links %s, probes and reuses temporary access across backup, restore and cleanup",
  async (provider) => {
    const { ctx, input, credentialId, organizationId } = await fixture(provider);
    const { data: result } = await getPlatformKernel().backupDestinations.create(ctx, input);
    expect(result.managed).toEqual(input.managed);
    expect(result.region).toBe(provider === "aws" ? "eu-west-1" : "auto");
    expect(result.bucket).toMatch(/^openship-backup-[a-f0-9]{32}$/);
    expect(result.lastVerifiedAt).toBeTruthy();
    expect(objects.size).toBe(0);
    const saved = (await repos.backupDestination.findById(result.id))!;
    expect(saved).toMatchObject({
      accessKeyIdEnc: null,
      secretAccessKeyEnc: null,
      managedCredentialId: credentialId,
    });
    expect(JSON.stringify([result, saved])).not.toMatch(/source-secret|temporary-/);
    expect(await providerDependencies.listProviderResources(ctx, input.managed)).toContainEqual(
      expect.objectContaining({
        kind: "backup",
        id: result.id,
        credentialId,
        bucket: result.bucket,
      }),
    );
    const store = async () => resolveDestination(await toAdapterRow(saved));
    await (await store()).put("snapshot", Readable.from([Buffer.from("recoverable")]), {});
    expect(await text(await (await store()).get("snapshot"))).toBe("recoverable");
    await (await store()).delete("snapshot");
    expect(objects.size).toBe(0);
    expect((await preflightDestination(ctx, result.id)).ok).toBe(true);
    expect(cloud.provision).toHaveBeenCalledExactlyOnceWith(result.bucket);
    expect(cloud.credentials.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(cloud.credentials.mock.calls.every(([bucket]) => bucket === result.bucket)).toBe(true);
    await expect(
      updateDestination(ctx, result.id, { endpoint: "https://other.invalid" }),
    ).rejects.toThrow(/Only the name/);
    await expect(toAdapterRow({ ...saved, bucket: "other" })).rejects.toThrow(/no longer matches/);
    await expect(preflightDraft(ctx, input, result.id)).rejects.toThrow(/saved destination/);
    await expect(
      updateDestination(ctx, result.id, { name: "Renamed", isDefault: true }),
    ).resolves.toMatchObject({ name: "Renamed" });
    await expect(deleteCredential(organizationId, credentialId)).rejects.toThrow(
      /backup destinations/,
    );
    if (provider === "cloudflare")
      await expect(
        updateCredential(organizationId, credentialId, { values: { accountId: "b".repeat(32) } }),
      ).rejects.toThrow(/backup destination/);
    objects.set("retained", "keep");
    await deleteDestination(ctx, result.id);
    expect(objects.get("retained")).toBe("keep");
    await deleteCredential(organizationId, credentialId);
    await expect(toAdapterRow(saved)).rejects.toThrow(/active backup connection/);
  },
);

it("checks a replacement token against linked storage before saving, without provisioning", async () => {
  const { ctx, input, credentialId, organizationId } = await fixture("cloudflare");
  const destination = await createDestination(ctx, input);
  const rotate = (apiToken: string) =>
    updateCredential(organizationId, credentialId, { values: { apiToken } });
  const stored = async () =>
    readCredentialSecrets((await repos.credential.findById(organizationId, credentialId))!)
      .apiToken;
  await expect(rotate("list-only")).rejects.toThrow(/backup destination/);
  expect(await stored()).toBe("source-secret");
  failRead = true;
  await expect(rotate("write-only")).rejects.toThrow(/backup destination/);
  expect(await stored()).toBe("source-secret");
  expect(objects.size).toBe(0);
  failRead = false;
  await rotate("replacement");
  expect(await stored()).toBe("replacement");
  expect(cloud.credentials).toHaveBeenLastCalledWith(destination.bucket);
  expect(cloud.provision).toHaveBeenCalledOnce();
});

it.each(["aws", "cloudflare"] as const)(
  "keeps %s storage bound to the same connection across an organization remap",
  async (provider) => {
    const { ctx, input, credentialId } = await fixture(provider);
    const { organizationId } = await seedOrg();
    const { id, bucket } = await createDestination(ctx, input);
    const saved = (await repos.backupDestination.findById(id))!;
    await expect(toAdapterRow({ ...saved, organizationId })).rejects.toThrow(
      /active backup connection/,
    );
    // A transfer preserves IDs and reauthorizes the connection in its new organization.
    await db
      .update(schema.credential)
      .set({ organizationId })
      .where(eq(schema.credential.id, credentialId));
    await db
      .update(schema.backupDestination)
      .set({ organizationId })
      .where(eq(schema.backupDestination.id, id));
    const moved = (await repos.backupDestination.findById(id))!;
    expect(await resolveDestination(await toAdapterRow(moved)).preflight()).toEqual({ ok: true });
    expect(cloud.credentials).toHaveBeenLastCalledWith(bucket);
    expect(cloud.provision).toHaveBeenCalledOnce();
    await expect(toAdapterRow(saved)).rejects.toThrow(/active backup connection/);
  },
);

it("keeps one default per workspace across regions and manual storage", async () => {
  const { ctx, input, organizationId } = await fixture("aws");
  const manual = await createDestination(ctx, {
    kind: "s3_compatible",
    name: "Existing storage",
    accessKeyId: "key",
    secretAccessKey: "secret",
    bucket: "existing",
    isDefault: true,
  });
  const primary = await createDestination(ctx, { ...input, isDefault: true });
  const secondary = await createDestination(ctx, { ...input, name: "West", region: "us-west-2" });
  expect(secondary.bucket).not.toBe(primary.bucket);
  const defaults = async () =>
    (await repos.backupDestination.listByOrganization(organizationId))
      .filter((row) => row.isDefault)
      .map((row) => row.id);
  expect(await defaults()).toEqual([primary.id]);
  await updateDestination(ctx, manual.id, { isDefault: true });
  expect(await defaults()).toEqual([manual.id]);
});

it("fails closed before provisioning for foreign accounts, invalid settings and untrusted endpoints", async () => {
  const { ctx, input } = await fixture("aws");
  const other = await fixture("cloudflare");
  await expect(createDestination(other.ctx, input)).rejects.toThrow(/active backup connection/);
  await expect(
    createDestination(ctx, { ...input, managed: { ...input.managed, provider: "cloudflare" } }),
  ).rejects.toThrow(/storage provider/);
  await expect(
    createDestination(ctx, { ...input, endpoint: "https://other.invalid" }),
  ).rejects.toThrow(/supplies/);
  await expect(createDestination(ctx, { ...input, accessKeyId: "other" })).rejects.toThrow(
    /supplies/,
  );
  await expect(createDestination(ctx, { ...input, region: "unknown" })).rejects.toThrow();
  await expect(
    createDestination(other.ctx, { ...other.input, region: "us-east-1" }),
  ).rejects.toThrow();
  await expect(createDestination({ ...ctx, userId: other.ctx.userId }, input)).rejects.toThrow();
  expect(cloud.provision).not.toHaveBeenCalled();
});

it("cleans up a failed probe and serializes retries on a single managed bucket", async () => {
  const { ctx, input, organizationId } = await fixture("cloudflare");
  failRead = true;
  await expect(createDestination(ctx, input)).rejects.toThrow();
  expect(objects.size).toBe(0);
  expect(await repos.backupDestination.listByOrganization(organizationId)).toEqual([]);
  failRead = false;
  const results = await Promise.allSettled([
    createDestination(ctx, input),
    createDestination(ctx, { ...input, name: "Again" }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(cloud.provision).toHaveBeenCalledTimes(2);
  expect(cloud.provision.mock.calls[0]).toEqual(cloud.provision.mock.calls[1]);
  expect(await repos.backupDestination.managedBindings(organizationId)).toHaveLength(1);
});
