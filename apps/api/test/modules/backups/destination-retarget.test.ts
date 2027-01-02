/**
 * Retargeting an `openship_server` destination at a different box was a no-op.
 *
 * `UpdateDestinationInput` had no `serverId` and `updateDestination` never carried one
 * into its allow-listed patch, so the dashboard's server picker sent the field, the
 * PATCH returned 200, the row kept the old server, and every subsequent backup wrote
 * to the machine the operator had just moved away from — including, for an operator
 * decommissioning a box, one they believed was no longer receiving data.
 *
 * The half that had to come with the fix: create guards the incoming serverId against
 * the caller's org, because the destination is what a backup SSHes into. Carrying the
 * field on the patch WITHOUT that check would have converted a silent no-op into
 * cross-org SSH impersonation, so both paths now share `assertServerUsable`.
 */

import { db, repos, schema } from "@repo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runConnectivityCheck } from "@repo/platform/engine/lib/connectivity";

vi.mock("@repo/platform/engine/lib/connectivity", async importOriginal => ({
  ...await importOriginal<object>(),
  runConnectivityCheck: vi.fn(async () => ({ ok: true, code: "ok" })),
}));

import {
  createDestination,
  preflightDraft,
  updateDestination,
} from "@repo/platform/engine/modules/backup-destinations/destination.service";
import { seedOrg } from "../../helpers/seed";

const ctx = (organizationId: string) => ({ organizationId, userId: "usr_1" }) as never;

let orgA: string;
let orgB: string;
let serverA1: string;
let serverA2: string;
let serverB: string;

async function seedServer(organizationId: string, name: string) {
  const id = `srv_${organizationId}_${name}`;
  await db
    .insert(schema.servers)
    .values({ id, organizationId, name, sshHost: `${name}.internal` });
  return id;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(schema.backupDestination);
  await db.delete(schema.servers);
  orgA = (await seedOrg()).organizationId;
  orgB = (await seedOrg()).organizationId;
  serverA1 = await seedServer(orgA, "box-one");
  serverA2 = await seedServer(orgA, "box-two");
  serverB = await seedServer(orgB, "victim");
});

const createServerDestination = (organizationId: string, serverId: string) =>
  createDestination(ctx(organizationId), {
    name: `dest-${serverId}`,
    kind: "openship_server",
    serverId,
    pathPrefix: "/backups",
  });

describe("updateDestination carries serverId", () => {
  it("retargets the destination at the new server", async () => {
    const created = await createServerDestination(orgA, serverA1);
    const updated = await updateDestination(ctx(orgA), created.id, { serverId: serverA2 });

    expect(updated.serverId).toBe(serverA2);
    // Read back from the row, not the serializer — the row is what a run resolves.
    expect((await repos.backupDestination.findById(created.id))!.serverId).toBe(serverA2);
  });

  it("leaves the server alone when the patch omits it", async () => {
    const created = await createServerDestination(orgA, serverA1);
    const updated = await updateDestination(ctx(orgA), created.id, { name: "renamed" });

    expect(updated.name).toBe("renamed");
    expect(updated.serverId).toBe(serverA1);
  });

  it("refuses another org's server instead of quietly storing it", async () => {
    const created = await createServerDestination(orgA, serverA1);
    await expect(
      updateDestination(ctx(orgA), created.id, { serverId: serverB }),
    ).rejects.toThrow(/not accessible/);
    expect((await repos.backupDestination.findById(created.id))!.serverId).toBe(serverA1);
  });

  it("refuses a server id that does not exist", async () => {
    const created = await createServerDestination(orgA, serverA1);
    await expect(
      updateDestination(ctx(orgA), created.id, { serverId: "srv_ghost" }),
    ).rejects.toThrow(/not accessible/);
  });

  it("refuses to CLEAR the server on an openship_server destination", async () => {
    // `toAdapterRow` calls a serverId-less openship_server row corrupted state, so
    // storing the null would break every run on it rather than disable anything.
    const created = await createServerDestination(orgA, serverA1);
    await expect(
      updateDestination(ctx(orgA), created.id, { serverId: null }),
    ).rejects.toThrow(/require a serverId/);
    expect((await repos.backupDestination.findById(created.id))!.serverId).toBe(serverA1);
  });

  it("refuses a server on a destination kind that has none", async () => {
    const local = await createDestination(ctx(orgA), {
      name: "s3",
      kind: "s3_compatible",
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "b",
      accessKeyId: "AK",
      secretAccessKey: "SK",
    });
    await expect(
      updateDestination(ctx(orgA), local.id, { serverId: serverA1 }),
    ).rejects.toThrow(/does not have a server/);
  });

  it("still lets a non-server destination be patched with an explicit null", async () => {
    // The dashboard's shared payload builder can send `serverId: null` for an s3 edit;
    // that is not a retarget and must not become an error.
    const s3 = await createDestination(ctx(orgA), {
      name: "s3b",
      kind: "s3_compatible",
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "b",
      accessKeyId: "AK",
      secretAccessKey: "SK",
    });
    await expect(
      updateDestination(ctx(orgA), s3.id, { serverId: null, bucket: "c" }),
    ).resolves.toMatchObject({ bucket: "c" });
  });

  it("create still refuses another org's server", async () => {
    await expect(createServerDestination(orgA, serverB)).rejects.toThrow(/not accessible/);
  });
});

describe("saved destination credential scope", () => {
  const sftp = { kind: "sftp", name: "Files", sshHost: "files.example.test", sshUser: "archive" } as const;
  const s3 = { kind: "s3_compatible", name: "Objects", bucket: "files", endpoint: "https://storage.example.test" } as const;

  it.each([{ sshHost: "second.example.test" }, { sshPort: 2222 }, { sshUser: "second" }])(
    "requires a fresh SFTP login on save and test for %j", async change => {
      const saved = await createDestination(ctx(orgA), { ...sftp, sftpPassword: "first" });
      await expect(updateDestination(ctx(orgA), saved.id, change)).rejects.toThrow(/new SFTP/);
      await expect(preflightDraft(ctx(orgA), { ...sftp, ...change }, saved.id)).rejects.toThrow(/new SFTP/);
      expect(runConnectivityCheck).not.toHaveBeenCalled();
      expect(await repos.backupDestination.findById(saved.id)).toMatchObject(sftp);
    },
  );

  it("allows normal edits and discards the old key and passphrase on a new login", async () => {
    const saved = await createDestination(ctx(orgA), { ...sftp, sftpPrivateKey: "key", sftpKeyPassphrase: "first" });
    await updateDestination(ctx(orgA), saved.id, { sshPort: 22, name: "Updated" });
    const current = await repos.backupDestination.findById(saved.id);
    const change = { sshUser: "second", sftpPassword: "second" };
    await preflightDraft(ctx(orgA), { ...sftp, ...change }, saved.id);
    expect(runConnectivityCheck).toHaveBeenCalledWith("backup-destination", expect.objectContaining({
      sftpPasswordEnc: expect.any(String), sftpPrivateKeyEnc: null, sftpKeyPassphraseEnc: null,
    }));
    await updateDestination(ctx(orgA), saved.id, change);
    expect(await repos.backupDestination.findById(saved.id)).toMatchObject({
      sshUser: "second", sftpPasswordEnc: expect.any(String), sftpPrivateKeyEnc: null, sftpKeyPassphraseEnc: null,
    });
    await expect(repos.backupDestination.update(saved.id, { sftpPasswordEnc: null }, current)).rejects.toThrow(/Destination changed/);
  });

  it("checks the effective S3 origin and requires both replacement keys", async () => {
    const saved = await createDestination(ctx(orgA), { ...s3, accessKeyId: "initial", secretAccessKey: "initial" });
    await updateDestination(ctx(orgA), saved.id, { endpoint: "https://STORAGE.example.test:443/" });
    await preflightDraft(ctx(orgA), { ...s3, endpoint: undefined }, saved.id);
    expect(runConnectivityCheck).toHaveBeenCalledTimes(1);
    for (const endpoint of [null, "http://storage.example.test", "https://storage.example.test:9000", "https://other.example.test"]) {
      await expect(updateDestination(ctx(orgA), saved.id, { endpoint, accessKeyId: "new" })).rejects.toThrow(/both access keys/);
      await expect(preflightDraft(ctx(orgA), { ...s3, endpoint, secretAccessKey: "new" }, saved.id)).rejects.toThrow(/both access keys/);
    }
    await expect(preflightDraft(ctx(orgA), sftp, saved.id)).rejects.toThrow(/change type/);
    expect(runConnectivityCheck).toHaveBeenCalledTimes(1);
    await updateDestination(ctx(orgA), saved.id, { endpoint: null, accessKeyId: "new", secretAccessKey: "new" });
    expect((await repos.backupDestination.findById(saved.id))?.endpoint).toBeNull();
  });
});
