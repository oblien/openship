import "../jobs/_env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";

const network = vi.hoisted(() => ({ connect: vi.fn(), exec: vi.fn(), dispose: vi.fn() }));
vi.mock("@repo/platform/engine/config/env", async original => {
  const actual = await original<typeof import("@repo/platform/engine/config/env")>();
  return { ...actual, env: { ...actual.env, CLOUD_MODE: true } };
});
vi.mock("@repo/adapters", async original => ({
  ...await original<typeof import("@repo/adapters")>(),
  createExecutor: network.connect,
}));

import { repos } from "@repo/db";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { decryptSecretField, encryptSecretField } from "@repo/platform/engine/lib/credential-encryption";
import { buildSshConfig } from "@repo/platform/engine/lib/ssh-manager";
import { migrationOrchestrator } from "@repo/platform/engine/modules/migration/migration.orchestrator";
import { migrationRoutes } from "../../../src/modules/migration/migration.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { seedOrg, seedProject, type SeededOrg } from "../../helpers/seed";

// Real router, authentication, permissions, schema, encryption and migrated DB.
// Only the remote SSH handshake is simulated; rejected requests must never dial.
const app = new Hono().onError(handleApiError).route("/api/migration", migrationRoutes);
const hostKey = Buffer.from("fixture-authenticated-host-public-key");
const input = { name: "Import source", sshHost: "93.184.216.34", sshAuthMethod: "password", sshPassword: "fixture-secret" };
type Grants = Parameters<typeof repos.patGrant.createMany>[1];

async function token(owner: SeededOrg, grants?: Grants) {
  const pat = mintPatToken();
  const row = await repos.personalAccessToken.create({
    ...owner, name: "Migration test", tokenPrefix: pat.tokenPrefix, tokenHash: pat.tokenHash,
    readOnly: false, scoped: !!grants, expiresAt: null,
  });
  if (grants) await repos.patGrant.createMany(row.id, grants);
  return pat.token;
}
async function request(method: string, path: string, auth?: string, body?: unknown) {
  const response = await app.request(`/api/migration${path}`, { method,
    headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let bodyValue: any;
  try { bodyValue = JSON.parse(raw); } catch { bodyValue = raw; }
  return { status: response.status, body: bodyValue };
}
async function runFixture() {
  const owner = await seedOrg();
  const auth = await token(owner);
  const source = await repos.server.create({ organizationId: owner.organizationId, purpose: "migration_source", sshHost: input.sshHost,
    sshAuthMethod: "password", sshPassword: encryptSecretField(input.sshPassword), sshHostKey: hostKey.toString("base64") });
  const workspace = await repos.cloudWorkspace.create({ organizationId: owner.organizationId, name: "Managed destination" });
  const target = (await repos.server.findByWorkspace(workspace.id, owner.organizationId))!;
  const project = await seedProject(owner.organizationId, { serverId: target.id });
  const run = await repos.dockerMigrationRun.create({ id: `mig_${randomUUID()}`, organizationId: owner.organizationId,
    sourceServerId: source.id, targetServerId: target.id, projectId: project.id, projectName: project.name,
    status: "awaiting_cutover", confirmationToken: "fixture-confirmation", mode: "cross_server",
    inputSnapshot: { serviceEnv: { app: { API_KEY: "fixture-runtime-secret" } } },
    recovery: { sourceRunningContainerIds: { app: "original-container" }, transferRunTag: "private-run-marker" },
  });
  return { owner, auth, source, target, project, run: run! };
}

it("returns the durable stop request without exposing private recovery data", async () => {
  const { auth, run } = await runFixture();
  await repos.dockerMigrationRun.updateRecovery(run.id, { transferRunTag: "" });
  await repos.dockerMigrationRun.transition(run.id, "moving_data");
  const stopped = await request("POST", `/migrations/${run.id}/cancel`, auth, {});
  expect(stopped.status).toBe(200);
  const detail = await request("GET", `/migrations/${run.id}`, auth);
  expect(detail.status).toBe(200);
  expect(detail.body.run.cancelRequested).toBe(true);
  expect(detail.body.run.status).toBe("moving_data");
  expect(detail.body.run).not.toHaveProperty("recovery");
  expect(JSON.stringify(detail.body)).not.toContain("fixture-runtime-secret");
  expect(network.connect).not.toHaveBeenCalled();
});

beforeEach(() => {
  vi.clearAllMocks();
  network.exec.mockResolvedValue("");
  network.dispose.mockResolvedValue(undefined);
  network.connect.mockImplementation(config => {
    if (!config.hostVerifier(hostKey)) throw new Error("SSH host key rejected");
    return { exec: network.exec, dispose: network.dispose };
  });
});

afterEach(() => vi.restoreAllMocks());

describe("Cloud migration HTTP boundaries", () => {
  it("requires the project and both Cloud plans to be writable in the same organization", async () => {
    const owner = await seedOrg();
    async function plan(org: SeededOrg, name: string) {
      const workspace = await repos.cloudWorkspace.create({ organizationId: org.organizationId, name });
      return (await repos.server.findByWorkspace(workspace.id, org.organizationId))!;
    }
    const source = await plan(owner, "Source");
    const target = await plan(owner, "Destination");
    const foreign = await plan(await seedOrg(), "Other organization");
    const project = await seedProject(owner.organizationId, { serverId: source.id });
    const begin = vi.spyOn(migrationOrchestrator, "begin").mockResolvedValue({
      migrationId: "mig_test", confirmationToken: "fixture-confirmation",
    });
    const move = (auth: string, targetServerId = target.id) => request("POST", "/project", auth, {
      projectId: project.id, targetServerId, intent: "move", transferMode: "auto",
    });
    const auth = await token(owner);
    expect((await move(auth, foreign.id)).status).toBe(404);
    expect((await move(auth, source.id)).status).toBe(400);
    const grants: Grants = [
      { resourceType: "server", resourceId: "*", permissions: ["read", "write"] },
      { resourceType: "project", resourceId: project.id, permissions: ["read", "write"] },
    ];
    for (const id of [source.id, target.id]) {
      const scoped = await token(owner, [...grants, { resourceType: "server", resourceId: id, permissions: ["read"] }]);
      expect((await move(scoped)).status).toBe(404);
    }
    const serversOnly = await token(owner, grants.slice(0, 1));
    expect((await move(serversOnly)).status).toBe(404);
    expect(begin).not.toHaveBeenCalled();
    const allowed = await move(await token(owner, grants));
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(begin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      organizationId: owner.organizationId, sourceServerId: source.id, targetServerId: target.id,
      projectMove: expect.objectContaining({ projectId: project.id, intent: "move" }),
      killOriginals: false,
    }));
  });

  it("requires authentication before source operations or scanning", async () => {
    for (const [method, path, body] of [["GET", "/sources"], ["POST", "/sources", input],
      ["POST", "/sources/test", input], ["POST", "/scan", { serverId: "unknown" }]] as const) {
      expect((await request(method, path, undefined, body)).status).toBe(401);
    }
    expect(network.connect).not.toHaveBeenCalled();
  });

  it.each([{ sshAuthMethod: "agent" }, { sshKeyPath: "/root/.ssh/id_ed25519" },
    { sshArgs: "-o ProxyCommand=whoami" }, { sshJumpHost: "private-host" },
    { isLocal: true }, { workspaceId: "foreign-workspace" }, { organizationId: "foreign-org" },
    { purpose: "deployment" }])("rejects unsafe or server-controlled fields: %j", async invalid => {
    const auth = await token(await seedOrg());
    expect((await request("POST", "/sources", auth, { ...input, ...invalid })).status).toBe(400);
    expect(network.connect).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:127.0.0.1"])(
    "refuses private destination %s before opening a connection", async sshHost => {
      const auth = await token(await seedOrg());
      const response = await request("POST", "/sources", auth, { ...input, sshHost });
      expect(response.status).toBe(400);
      expect(network.connect).not.toHaveBeenCalled();
    });

  it("encrypts saved credentials, pins authenticated host identity and returns no secrets", async () => {
    const owner = await seedOrg();
    const auth = await token(owner);
    const verified = await request("POST", "/sources/test", auth, input);
    expect(verified.status).toBe(200);
    expect(verified.body.fingerprint).toMatch(/^SHA256:/);
    expect(await repos.server.listMigrationSources(owner.organizationId)).toEqual([]);
    const response = await request("POST", "/sources", auth, input);
    expect(response.status).toBe(201);
    const stored = (await repos.server.get(response.body.server.id))!;
    expect(stored.organizationId).toBe(owner.organizationId);
    expect(stored.sshPassword).toMatch(/^enc1:/);
    expect(decryptSecretField(stored.sshPassword)).toBe(input.sshPassword);
    expect(stored.sshHostKey).toBe(hostKey.toString("base64"));
    const config = await buildSshConfig(stored);
    expect((config!.hostVerifier as (key: Buffer) => boolean)(Buffer.from("different-server"))).toBe(false);
    expect(response.body.server.capabilities).toMatchObject({ exec: false, terminal: false, hostConfiguration: false });
    for (const result of [response, await request("GET", "/sources", auth)]) {
      expect(JSON.stringify(result.body)).not.toContain(input.sshPassword);
      expect(JSON.stringify(result.body)).not.toContain("sshHostKey");
    }
    expect(network.dispose).toHaveBeenCalledTimes(2);
  });

  it("never treats a migration source as a destination, or permits in-place Cloud adoption", async () => {
    const { auth, source } = await runFixture();
    const result = await request("POST", "/preview", auth, { sourceServerId: source.id, targetServerId: source.id, serviceNames: ["app"] });
    expect(result.status).toBe(403);
    expect(result.body.code).toBe("MIGRATION_SOURCE_ONLY");
    expect((await request("POST", "/adopt", auth, { serverId: source.id, projectName: "app", serviceNames: ["app"] })).status).toBe(404);
    expect(network.connect).not.toHaveBeenCalled();
  });

  it("isolates source inventory, scans, run state, cutover and disconnect across organizations", async () => {
    const { source, target, run } = await runFixture();
    const foreignAuth = await token(await seedOrg());
    expect((await request("GET", "/sources", foreignAuth)).body.sources).toEqual([]);
    for (const [method, path, body] of [
      ["POST", "/scan", { serverId: source.id }],
      ["GET", `/migrations/${run.id}`],
      ["GET", `/active?serverId=${target.id}`],
      ["GET", `/runs?serverId=${source.id}`],
      ["POST", `/migrations/${run.id}/cutover`, { confirmationToken: run.confirmationToken, kill: true }],
      ["DELETE", `/sources/${source.id}`],
    ] as const) expect((await request(method, path, foreignAuth, body)).status).toBe(404);
    expect(network.connect).not.toHaveBeenCalled();
    expect(await repos.server.get(source.id)).not.toBeNull();
  });

  it("requires scoped access to both endpoints and the project, including history and mutations", async () => {
    const { owner, source, target, project, run } = await runFixture();
    const sourceGrant = { resourceType: "server" as const, resourceId: source.id, permissions: ["read" as const, "write" as const] };
    const serversGrant = { ...sourceGrant, resourceId: "*" };
    const projectGrant = { resourceType: "project" as const, resourceId: project.id, permissions: ["read" as const, "write" as const] };
    // The collection route requires server scope; concrete denials must still
    // win inside the controller. A server grant never implies project access.
    for (const grants of [[serversGrant, { ...sourceGrant, resourceId: target.id, permissions: [] }, projectGrant], [serversGrant]]) {
      const auth = await token(owner, grants);
      expect((await request("GET", `/migrations/${run.id}`, auth)).status).toBe(404);
      const history = await request("GET", `/runs?serverId=${source.id}`, auth);
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      expect(history.body.runs).toEqual([]);
      expect((await request("POST", `/migrations/${run.id}/cutover`, auth, { confirmationToken: run.confirmationToken, kill: true })).status).toBe(404);
    }
    const allowed = await token(owner, [serversGrant, projectGrant]);
    const detail = await request("GET", `/migrations/${run.id}`, allowed);
    expect(detail.status).toBe(200);
    expect(detail.body.run.confirmationToken).toBe(run.confirmationToken);
    expect(detail.body.run).not.toHaveProperty("recovery");
    expect(JSON.stringify(detail.body)).not.toContain("fixture-runtime-secret");
    const history = await request("GET", `/runs?serverId=${source.id}`, allowed);
    expect(history.body.runs).toHaveLength(1);
    expect(history.body.runs[0]).not.toHaveProperty("confirmationToken");
    expect(history.body.runs[0]).not.toHaveProperty("inputSnapshot");
    expect(history.body.runs[0]).not.toHaveProperty("recovery");
  });

  it("preserves the source connection until all migration and recovery work finishes", async () => {
    const { auth, source, run } = await runFixture();
    expect((await request("DELETE", `/sources/${source.id}`, auth)).status).toBe(409);
    await repos.dockerMigrationRun.transition(run.id, "rolled_back");
    // A terminal outcome with a leftover trust marker is still recoverable work.
    expect((await request("DELETE", `/sources/${source.id}`, auth)).status).toBe(409);
    await repos.dockerMigrationRun.updateRecovery(run.id, { transferRunTag: null });
    expect((await request("DELETE", `/sources/${source.id}`, auth)).status).toBe(200);
    expect(await repos.server.get(source.id)).toBeUndefined();
  });
});

describe("retaining migration originals without runtime changes", () => {
  const finish = (id: string, auth: string, token = "fixture-confirmation") =>
    request("POST", `/migrations/${id}/cutover`, auth, {
      confirmationToken: token,
      kill: false,
      restartOriginals: false,
    });

  async function settledFixture() {
    const f = await runFixture();
    await repos.dockerMigrationRun.updateRecovery(f.run.id, { transferRunTag: null });
    return f;
  }

  it("finishes a previously failed keep decision without contacting either host or deleting its project", async () => {
    const runtime = await import("@repo/platform/engine/modules/migration/migration-runtime");
    const hostActivity = vi
      .spyOn(runtime, "withMigrationActivity")
      .mockRejectedValue(new Error("No host activity permitted"));
    const { auth, run, project } = await settledFixture();
    await repos.dockerMigrationRun.transition(run.id, "awaiting_cutover", {
      errorMessage: "Source SSH handshake timed out",
    });
    expect((await finish(run.id, auth)).status).toBe(200);
    const ended = (await repos.dockerMigrationRun.findById(run.id))!;
    expect(ended.status).toBe("succeeded");
    expect(ended.errorMessage).toBeNull();
    expect(ended.finishedAt).toBeInstanceOf(Date);
    expect(ended.executionFinishedAt).toBeInstanceOf(Date);
    expect(ended.recovery.sourceRunningContainerIds).toEqual({ app: "original-container" });
    expect(await repos.project.findById(project.id)).toBeDefined();
    expect(await repos.dockerMigrationRun.findActiveForProject(project.id)).toBeNull();
    expect(network.connect).not.toHaveBeenCalled();
    expect(network.exec).not.toHaveBeenCalled();
    expect(hostActivity).not.toHaveBeenCalled();
  });

  it("keeps token, organization and scoped project permission gates", async () => {
    const { owner, auth, run } = await settledFixture();
    expect((await finish(run.id, auth, "wrong-token")).status).toBe(403);
    expect((await finish(run.id, await token(await seedOrg()))).status).toBe(404);
    const serverOnly = await token(owner, [
      { resourceType: "server", resourceId: "*", permissions: ["read", "write"] },
    ]);
    expect((await finish(run.id, serverOnly)).status).toBe(404);
    expect((await repos.dockerMigrationRun.findById(run.id))?.status).toBe("awaiting_cutover");
    expect(network.connect).not.toHaveBeenCalled();
  });

  it.each([
    { pendingItems: [{ key: "volume:data", reason: "missing" }] },
    { recovery: { transferRunTag: "unfinished-transfer" } },
    { recovery: { targetRunningContainerIds: ["paused-target"] } },
    {
      recovery: {
        sourceProject: {
          serverId: "source",
          workspaceId: null,
          activeDeploymentId: null,
          services: [],
        },
      },
    },
  ])("does not abandon unfinished data or recovery: %j", async (patch) => {
    const { auth, run } = await settledFixture();
    await repos.dockerMigrationRun.transition(run.id, "awaiting_cutover", patch);
    expect((await finish(run.id, auth)).status).toBe(409);
    expect((await repos.dockerMigrationRun.findById(run.id))?.status).toBe("awaiting_cutover");
    expect(network.connect).not.toHaveBeenCalled();
  });

  it("does not bypass an executing worker or a project deletion claim", async () => {
    const { owner, auth, run, project } = await settledFixture();
    expect(
      await repos.dockerMigrationRun.claimExecution({
        id: run.id,
        organizationId: owner.organizationId,
        from: "awaiting_cutover",
        to: "awaiting_cutover",
      }),
    ).toBeDefined();
    expect((await finish(run.id, auth)).status).toBe(409);
    await repos.dockerMigrationRun.acknowledgeExecutionFinished(run.id);
    await repos.project.claimDeletion(project.id);
    expect((await finish(run.id, auth)).status).toBe(409);
    expect((await repos.dockerMigrationRun.findById(run.id))?.status).toBe("awaiting_cutover");
    expect(network.connect).not.toHaveBeenCalled();
  });

  it("allows only one concurrent decision and never reverses destructive cutover", async () => {
    const { auth, run } = await settledFixture();
    const responses = await Promise.all([finish(run.id, auth), finish(run.id, auth)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const other = await settledFixture();
    await repos.dockerMigrationRun.transition(other.run.id, "cutover");
    expect((await finish(other.run.id, other.auth)).status).toBe(409);
    expect((await repos.dockerMigrationRun.findById(other.run.id))?.status).toBe("cutover");
    expect(network.connect).not.toHaveBeenCalled();
  });
});
