import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { installFakeRunner, seedOwner, type SeededOwner } from "../jobs/_harness";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { archiveSourceDirectory } from "@repo/platform/source-files";
import {
  deleteFolderSession,
  getFolderSession,
} from "@repo/platform/engine/modules/projects/folder/session-store";
import type { FolderSessionResult, StagedSource } from "@repo/contracts";
import { MAX_SOURCE_BYTES, uploadContentLengthLimit } from "@repo/core";
import { repos } from "@repo/db";
import { managementNamespace } from "@repo/platform/engine/modules/billing/management.service";
import { env } from "@repo/platform/engine/config/env";

installFakeRunner();
const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);
const sessions: string[] = [];
let root: string, scratch: string, origin: string;
let owner: SeededOwner;
let otherOwner: SeededOwner;
let managedServerId: string;
const originalCloudMode = env.CLOUD_MODE;
let server: ReturnType<typeof serve>;
let archive: Buffer, digest: string;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "openship-upload-http-test-"));
  scratch = join(root, "staging");
  const source = join(root, "input");
  await mkdir(source);
  await mkdir(scratch);
  vi.stubEnv("TMPDIR", scratch);
  vi.stubEnv("OPENSHIP_NATIVE", "false");
  // Incompressible bytes ensure the gzip itself crosses the reported 10 MiB
  // boundary, rather than merely expanding to that size after extraction.
  const payload = randomBytes(12 * 1024 * 1024);
  digest = sha256(payload);
  await writeFile(join(source, "payload.bin"), payload);
  await writeFile(join(source, "index.html"), "<h1>Folder preview</h1>");
  const packed = await archiveSourceDirectory(source, { temporaryRoot: join(root, "archives") });
  try {
    archive = await readFile(packed.path);
  } finally {
    await packed.dispose();
  }
  expect(archive.byteLength).toBeGreaterThan(10 * 1024 * 1024);
  owner = await seedOwner();
  otherOwner = await seedOwner();
  const managed = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Upload destination" });
  managedServerId = (await repos.server.findByWorkspace(managed.id, owner.orgId))!.id;
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  origin = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterEach(async () => {
  env.CLOUD_MODE = originalCloudMode;
  for (const id of sessions.splice(0)) {
    const session = deleteFolderSession(id);
    if (session?.stagingDir) await rm(session.stagingDir, { recursive: true, force: true });
  }
});
afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

async function open(name?: string) {
  const response = await fetch(`${origin}/api/projects/folder/session`, {
    method: "POST",
    headers: { ...owner.auth, "Content-Type": "application/json" },
    body: JSON.stringify({ ...(env.CLOUD_MODE ? { serverId: managedServerId } : {}), ...(name ? { name } : {}) }),
  });
  expect(response.status).toBe(200);
  const target = (await response.json()) as FolderSessionResult;
  sessions.push(target.sessionId);
  expect(target.upload.absoluteUrl).toBe(
    `${origin}/api/projects/folder/upload/${target.sessionId}`,
  );
  expect(uploadContentLengthLimit(target.upload.method, new URL(target.upload.absoluteUrl).pathname)).toBe(MAX_SOURCE_BYTES);
  return target;
}

function chunkedBody(bytes: Buffer) {
  return Readable.toWeb(
    Readable.from(
      (function* () {
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
          yield bytes.subarray(offset, offset + 64 * 1024);
      })(),
    ),
  );
}

function upload(target: FolderSessionResult, bytes = archive, chunked = false, account = owner) {
  const body = chunked ? chunkedBody(bytes) : new Blob([new Uint8Array(bytes)]);
  return fetch(target.upload.absoluteUrl, {
    method: "POST",
    headers: { ...account.auth, ...target.upload.headers },
    body,
    duplex: "half",
    signal: AbortSignal.timeout(15_000),
  } as RequestInit);
}

it("opens a local upload session with omitted options and rejects malformed options", async () => {
  env.CLOUD_MODE = false;
  for (const body of [undefined, "", "{invalid"]) {
    const response = await fetch(`${origin}/api/projects/folder/session`, {
      method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
    const result = await response.json() as FolderSessionResult;
    if (result.sessionId) sessions.push(result.sessionId);
    expect(response.status).toBe(body ? 400 : 200);
    if (!body) expect(result.sessionId).toBeTruthy();
  }
});

it("binds Cloud HTML uploads to an authorized connected server and checks its plan before staging", async () => {
  env.CLOUD_MODE = true;
  const { orgId, auth } = await seedOwner();
  const connected = await repos.server.create({ organizationId: orgId, sshHost: "192.0.2.15" });
  const submit = (serverId: string) => fetch(origin + "/api/projects/folder/files", {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ serverId, files: { "index.html": "<h1>Customer site</h1>" } }),
  });
  await repos.managementBilling.ensure(orgId, managementNamespace(orgId));
  await repos.managementBilling.update(orgId, { checkedAt: new Date(), verified: null });
  expect((await submit(connected.id)).status).toBe(402);
  await repos.managementBilling.update(orgId, {
    checkedAt: new Date(),
    verified: {
      servers: 1, baseIncluded: false, priceCents: 500, status: "active",
      cancelAtPeriodEnd: false, periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
    },
  });
  const local = await repos.server.create({ organizationId: orgId, isLocal: true, sshHost: "127.0.0.1" });
  const migration = await repos.server.create({
    organizationId: orgId, purpose: "migration_source", sshHost: "192.0.2.20",
    sshHostKey: "test-host-key", sshAuthMethod: "password", sshPassword: "fixture",
  });
  expect((await submit(managedServerId)).status).toBe(404);
  expect((await submit(local.id)).status).toBe(403);
  expect((await submit(migration.id)).status).toBe(403);
  expect(await readdir(scratch)).toEqual([]);

  const response = await submit(connected.id);
  expect(response.status, await response.clone().text()).toBe(200);
  const target = await response.json() as StagedSource;
  sessions.push(target.sessionId);
  expect(target.serverId).toBe(connected.id);
  expect(target.workspaceId).toBeUndefined();
  const scan = await fetch(origin + "/api/projects/folder/scan/" + target.sessionId, {
    method: "POST", headers: auth,
  });
  expect(scan.status).toBe(200);
  expect(await scan.json()).toMatchObject({ serverId: connected.id, stack: "static" });
});

it("lets a new Cloud account upload and detect a folder before choosing a plan", async () => {
  env.CLOUD_MODE = true;
  const account = await seedOwner();
  const headers = { ...account.auth, "Content-Type": "application/json" };
  const opened = await fetch(`${origin}/api/projects/folder/session`, {
    method: "POST", headers, body: JSON.stringify({ name: "preview" }),
  });
  expect(opened.status, await opened.clone().text()).toBe(200);
  const target = await opened.json() as FolderSessionResult;
  sessions.push(target.sessionId);
  const uploaded = await upload(target, archive, false, account);
  expect(uploaded.status, await uploaded.clone().text()).toBe(200);
  const scan = await fetch(`${origin}/api/projects/folder/scan/${target.sessionId}`, {
    method: "POST", headers, body: JSON.stringify({ includeEnv: true }),
  });
  expect(scan.status, await scan.clone().text()).toBe(200);
  expect(await scan.json()).toMatchObject({
    name: "preview", stack: "static", serverId: target.serverId, workspaceId: target.workspaceId,
  });
  const spaces = await repos.cloudWorkspace.listByOrganization(account.orgId);
  expect(spaces).toMatchObject([{ id: target.workspaceId, planTierId: "free", operation: null }]);
});

describe.each([false, true])("authenticated folder upload over HTTP (Cloud: %s)", (cloudMode) => {
  beforeEach(() => { env.CLOUD_MODE = cloudMode; });
  it("gates artifact sessions before staging and enforces the advertised archive type", async () => {
    const response = await fetch(origin + "/api/projects/folder/session", {
      method: "POST",
      headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ artifact: true, ...(cloudMode && { serverId: managedServerId }) }),
    });
    if (cloudMode) {
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("self-hosted");
      expect(await readdir(scratch)).toEqual([]);
      return;
    }
    expect(response.status).toBe(200);
    const target = await response.json() as FolderSessionResult;
    sessions.push(target.sessionId);
    expect(new Headers(target.upload.headers).get("content-type")).toBe("application/zip");
    const invalid = await upload(target, Buffer.from("invalid zip"));
    expect(invalid.status).toBe(400);
    const session = getFolderSession(target.sessionId)!;
    expect(session.uploaded).toBe(false);
    expect(await readdir(session.stagingDir!)).toEqual([]);
  });

  it.each([undefined, "my-folder-app"])("uses a client name or stable fallback instead of the staging path: %s", async (name) => {
    const target = await open(name);
    const uploaded = await upload(target);
    expect(uploaded.status).toBe(200);
    const response = await fetch(`${origin}/api/projects/folder/scan/${target.sessionId}`, {
      method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" }, body: "",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ name: name ?? "app" });
  });

  it("scans staged source files without applying the free publisher's file policy", async () => {
    const response = await fetch(`${origin}/api/projects/folder/files`, {
      method: "POST",
      headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(cloudMode ? { serverId: managedServerId } : {}),
        name: "generated-site",
        files: {
          "index.html": "<h1>مرحبا</h1>", "assets/style.css": "body { margin: 0 }",
          "assets/labels.json": "{}", "notes.txt": "for the build",
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const target = await response.json() as StagedSource;
    sessions.push(target.sessionId);
    const session = getFolderSession(target.sessionId)!;
    expect(session.uploaded).toBe(true);
    expect(session.serverId).toBe(cloudMode ? managedServerId : undefined);
    expect(await readFile(join(session.stagingDir!, "index.html"), "utf8")).toBe("<h1>مرحبا</h1>");
    expect(await readFile(join(session.stagingDir!, "assets/style.css"), "utf8")).toBe("body { margin: 0 }");
    expect(await readFile(join(session.stagingDir!, "assets/labels.json"), "utf8")).toBe("{}");
    expect(await readFile(join(session.stagingDir!, "notes.txt"), "utf8")).toBe("for the build");
    const scan = await fetch(`${origin}/api/projects/folder/scan/${target.sessionId}`, {
      method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" }, body: "{}",
    });
    expect(scan.status, await scan.clone().text()).toBe(200);
    expect(await scan.json()).toMatchObject({ name: "generated-site", stack: "static" });
    expect(await readdir(scratch)).toEqual([basename(session.stagingDir!)]);
  });

  it.each([
    { files: {} },
    { files: { "../escape": "secret" } },
    { files: { "/absolute": "secret" } },
    { files: { "a\\b": "secret" } },
    { files: { "index.html": 42 } },
    { files: { "index.html": "site" }, localPath: "/etc" },
  ])("rejects malformed or unsafe JSON source without leaving staging files: %j", async (input) => {
    const response = await fetch(`${origin}/api/projects/folder/files`, {
      method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cloudMode ? { serverId: managedServerId } : {}), ...input }),
    });
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await readdir(scratch)).toEqual([]);
  });

  it.each([
    { size: 4_000_000, chunked: false },
    { size: 12_000_000, chunked: false },
    { size: 12_000_000, chunked: true },
  ])(
    "returns 413 during an oversized upload and allows immediate archive fallback (%j)",
    async ({ size, chunked }) => {
      const json = JSON.stringify({ files: { "index.html": "x".repeat(size) } });
      const response = await fetch(`${origin}/api/projects/folder/files`, {
        method: "POST",
        headers: { ...owner.auth, "Content-Type": "application/json" },
        body: chunked ? chunkedBody(Buffer.from(json)) : json,
        duplex: "half",
      } as RequestInit);
      expect(response.status).toBe(413);
      expect(response.headers.get("connection")).toBe("close");
      expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(await readdir(scratch)).toEqual([]);
      expect((await open()).sessionId).toBeTruthy();
    },
  );

  it("delivers the full 413 even when the uploader stops sending mid-request", async () => {
    const upload = request(`${origin}/api/projects/folder/files`, {
      method: "POST",
      headers: { ...owner.auth, "Content-Type": "application/json", "Content-Length": "4000001" },
      signal: AbortSignal.timeout(5_000),
    });
    try {
      const pending = once(upload, "response");
      upload.write("{");
      const [response] = await pending;
      expect(response.statusCode).toBe(413);
      let body = "";
      for await (const chunk of response) body += chunk;
      expect(JSON.parse(body)).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      upload.destroy();
    }
  });

  it("returns the safe Compose refusal through the actual folder scan route", async () => {
    const source = await mkdtemp(join(root, "host-network-"));
    await writeFile(join(source, "compose.yaml"), "services:\n  web:\n    image: nginx:alpine\n    network_mode: host\n");
    const packed = await archiveSourceDirectory(source, { temporaryRoot: join(root, "archives") });
    try {
      const target = await open();
      expect((await upload(target, await readFile(packed.path))).status).toBe(200);
      const response = await fetch(`${origin}/api/projects/folder/scan/${target.sessionId}`, {
        method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" }, body: "{}",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "COMPOSE_CONFIGURATION_INVALID", error: expect.stringContaining("network_mode"),
      });
    } finally { await packed.dispose(); }
  });
  it.each([false, true])("preserves every byte above 10 MiB (chunked: %s)", async (chunked) => {
    const target = await open();
    const response = await upload(target, archive, chunked);
    expect(response.status, await response.text()).toBe(200);
    const session = getFolderSession(target.sessionId)!;
    expect(session.uploaded).toBe(true);
    expect(sha256(await readFile(join(session.stagingDir!, "payload.bin")))).toBe(digest);
    expect(await readdir(scratch)).toEqual([basename(session.stagingDir!)]);
    const duplicate = await upload(target);
    expect(duplicate.status).toBe(409);
    await duplicate.body?.cancel();
  });

  it("rejects a truncated gzip, cleans temporary files, and allows a complete retry", async () => {
    const target = await open();
    const response = await upload(target, archive.subarray(0, 10 * 1024 * 1024));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/incomplete|truncated/i) });
    const session = getFolderSession(target.sessionId)!;
    expect(session.uploaded).toBe(false);
    expect(session.uploading).toBe(false);
    expect(await readdir(session.stagingDir!)).toEqual([]);
    expect(await readdir(scratch)).toEqual([basename(session.stagingDir!)]);
    const retry = await upload(target);
    expect(retry.status, await retry.text()).toBe(200);
    expect(sha256(await readFile(join(session.stagingDir!, "payload.bin")))).toBe(digest);
  });

  it("returns 413 for a declared body above the documented 300 MB limit", async () => {
    const target = await open();
    // Exercise the actual route's early header rejection without transmitting
    // 300 MB or lying to the socket client's own Content-Length validator.
    const response = await app.request(target.upload.absoluteUrl, {
      method: "POST",
      headers: { ...owner.auth, ...target.upload.headers, "Content-Length": "300000001" },
      body: new Uint8Array(),
    });
    expect(response.status).toBe(413);
    expect(response.headers.get("connection")).toBe("close");
    expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    const session = getFolderSession(target.sessionId)!;
    expect(session.uploaded).toBe(false);
    expect(await readdir(session.stagingDir!)).toEqual([]);
  });
  it("rejects another organization and invalid upload tickets without staging bytes", async () => {
    const target = await open();
    for (const headers of [
      { ...otherOwner.auth, ...target.upload.headers },
      { ...owner.auth, ...target.upload.headers, "x-upload-ticket": "wrong-ticket" },
    ]) {
      const response = await fetch(target.upload.absoluteUrl, { method: "POST", headers, body: new Blob([new Uint8Array(archive)]) });
      expect([403, 404]).toContain(response.status);
      await response.body?.cancel();
      const session = getFolderSession(target.sessionId)!;
      expect(session.uploaded).toBe(false);
      expect(await readdir(session.stagingDir!)).toEqual([]);
    }
  });
});
