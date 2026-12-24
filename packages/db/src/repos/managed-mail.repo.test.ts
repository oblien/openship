import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createDatabase,
  createRepositories,
  eq,
  schema,
  type DatabaseConnection,
} from "../factory";

let connection: DatabaseConnection;
let repos: ReturnType<typeof createRepositories>;
beforeAll(async () => {
  connection = await createDatabase({ driver: "pglite", dataDir: "memory://" });
  repos = createRepositories(connection.db, { encrypt: (v) => v, decrypt: (v) => v });
  await connection.db
    .insert(schema.organization)
    .values(["a", "b"].map((id) => ({ id, name: id })));
}, 60_000);
afterAll(() => connection?.close());

it("reserves each engine and organization once, and quarantines deleted owners' inboxes", async () => {
  const repo = repos.managedMail;
  const claim = (org: string, id: string, engine: string) =>
    repo.claim({
      organizationId: org,
      id,
      engine,
      hostname: engine + ".example",
      placement: "standard",
    });
  const results = await Promise.all([claim("a", "one", "engine"), claim("b", "two", "engine")]);
  const winner = results.find(Boolean)!;
  expect(results.filter(Boolean)).toHaveLength(1);
  const org = winner.organizationId!;
  expect(await repo.owner(winner.id)).toBe(org);
  expect(await claim(org, "three", "spare")).toBeNull();
  expect(await repo.occupied("spare", "spare.example")).toBe(false);
  await repo.ensureAccount(org, "private-mail");
  await repo.updateAccount(org, { checkout: { plan: "solo", key: "key" } });
  expect(await repo.billingOwner("private-mail")).toMatchObject({
    organizationId: org,
    checkout: { key: "key" },
  });
  await connection.db.delete(schema.organization).where(eq(schema.organization.id, org));
  expect(await repo.owner(winner.id)).toBeNull();
  expect(await repo.occupied("new-worker-origin", "engine.example")).toBe(true);
  expect(await claim(org === "a" ? "b" : "a", "four", "engine")).toBeNull();
  expect(await repo.billingOwner("private-mail")).toBeUndefined();
});

it("shares an explicitly shared host across organizations and prevents changing its identity or mode", async () => {
  const ids = ["shared-a", "shared-b", "shared-c"];
  await connection.db.insert(schema.organization).values(ids.map(id => ({ id, name: id })));
  const claim = (org: string, shared: boolean, engine = "pool") => repos.managedMail.claim({
    id: org, organizationId: org, shared, engine, placement: "standard", hostname: "mail.pool.test",
  });
  expect((await Promise.all(ids.slice(0, 2).map(org => claim(org, true)))).every(Boolean)).toBe(true);
  expect(await claim(ids[2]!, false)).toBeNull();
  expect(await claim(ids[2]!, true, "renamed")).toBeNull();
  expect(await repos.managedMail.occupied("pool", "mail.pool.test", true)).toBe(false);
  expect(await repos.managedMail.occupied("pool", "mail.pool.test")).toBe(true);
});

it("attaches a funded VM as one customer Apps destination and rejects another workspace or VM", async () => {
  const organizationId = "dedicated-owner";
  await connection.db.insert(schema.organization).values({ id: organizationId, name: organizationId });
  const order = await repos.managedMail.createOrder({
    id: "managed-mail-funded", organizationId, placement: "dedicated", provisioning: true,
    cloudServerId: "vm-funded", billingNamespace: "openship-mail-vm-funded", orderState: "funded",
    order: { plan: "team", storageGB: 100, vmMonthlyCents: 1400, sendingMonthlyCents: 500, cpuCores: 2, memoryMB: 4096, diskGB: 125 },
  });
  const attach = (org: string, vmId: string) =>
    repos.cloudWorkspace.attachDedicatedMailVm(org, order!.id, vmId, "test-image");
  await expect(attach("someone-else", "vm-funded")).rejects.toThrow();
  await expect(attach(organizationId, "another-vm")).rejects.toThrow();
  const [a, b] = await Promise.all([attach(organizationId, "vm-funded"), attach(organizationId, "vm-funded")]);
  expect(a.id).toBe(b.id);
  expect(await repos.cloudWorkspace.listByOrganization(organizationId)).toHaveLength(1);
  expect(await repos.server.findByWorkspace(a.id, organizationId)).toMatchObject({ workspaceId: a.id, sshHost: null });
  expect(await repos.cloudDockerWorkspace.find({ ownerWorkspaceId: a.id }, organizationId)).toMatchObject({
    namespace: order!.billingNamespace, workspaceId: "vm-funded", resources: { cpuCores: 2, memoryMb: 4096, diskMb: 128000 },
  });
});

it("enforces the same organization on sender ownership and recipient reservations", async () => {
  const repo = repos.managedMail;
  const owner = "mail-plan-owner", other = "mail-plan-neighbor";
  await connection.db.insert(schema.organization).values([owner, other].map(id => ({ id, name: id })));
  const serviceId = "private-mail-service";
  await repo.claim({ id: serviceId, organizationId: owner, engine: "private-engine", hostname: "mail.owner.test", placement: "dedicated" });
  const sender = { serviceId, domain: "owner.test", providerId: "sender" };
  const message = { serviceId, requestId: "send", payloadHash: "message", recipients: 1 };
  await expect(repo.reserveSender({ ...sender, organizationId: other })).rejects.toThrow();
  await expect(repo.reserveSubmission({ ...message, organizationId: other })).rejects.toThrow();
  await repo.reserveSender({ ...sender, organizationId: owner });
  await repo.reserveSubmission({ ...message, organizationId: owner });
  await repo.updateSubmission(owner, message.requestId, { receiptId: "receipt" });
  await repo.settleReceipt(owner, "receipt", "released");
  await repo.settleReceipt(owner, "receipt", "pending");
  await repo.settleReceipt(owner, "receipt", "accepted");
  expect((await repo.submission(owner, message.requestId))?.status).toBe("released");
  await connection.db.delete(schema.organization).where(eq(schema.organization.id, owner));
  expect(await repo.senderBindings(owner)).toEqual([]);
  expect(await repo.submission(owner, message.requestId)).toBeUndefined();
});

it("cannot retain a recovery copy after settling a reservation or attaching a receipt", async () => {
  const repo = repos.managedMail;
  const org = "replay-workspace";
  await connection.db.insert(schema.organization).values({ id: org, name: org });
  const message = { organizationId: org, requestId: "encrypted", payloadHash: "hash", recipients: 1, replayEncrypted: "sealed", replayExpiresAt: new Date(Date.now() + 60000) };
  await repo.reserveSubmission(message);
  for (const patch of [{ status: "released" }, { status: "accepted" }, { receiptId: "receipt" }] as const)
    await expect(repo.updateSubmission(org, "encrypted", patch)).rejects.toThrow();
  expect(await repo.submission(org, "encrypted")).toMatchObject({ ...message, status: "pending", receiptId: null });
  await repo.updateSubmission(org, "encrypted", { status: "accepted", receiptId: "receipt", replayEncrypted: null, replayExpiresAt: null });
  expect(await repo.submission(org, "encrypted")).toMatchObject({ status: "accepted", receiptId: "receipt", replayEncrypted: null, replayExpiresAt: null });
});
