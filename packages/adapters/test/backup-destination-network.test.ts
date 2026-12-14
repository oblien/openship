import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupDestinationRow } from "../src/backup/types";
import { resolveDestination } from "../src/backup/registry";
import "../src/backup/destinations/s3";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => dns);

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function endpoint() {
  const hit = vi.fn();
  const server = createServer((_req, res) => {
    hit();
    res.writeHead(200, { "Content-Length": "0" });
    res.end();
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { hit, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function row(endpoint: string, publicNetworkOnly: boolean): BackupDestinationRow {
  return {
    id: "backup",
    organizationId: "tenant",
    name: "backup",
    kind: "s3_compatible",
    endpoint,
    region: "us-east-1",
    bucket: "test",
    pathPrefix: null,
    sshHost: null,
    sshPort: null,
    sshUser: null,
    accessKeyIdEnc: "test-key",
    secretAccessKeyEnc: "test-secret",
    sftpPasswordEnc: null,
    sftpPrivateKeyEnc: null,
    sftpKeyPassphraseEnc: null,
    publicNetworkOnly,
  };
}

describe("backup destination network boundary", () => {
  it("blocks a retained Cloud destination before any request reaches a private service", async () => {
    const target = await endpoint();
    await expect(
      Promise.resolve().then(() => resolveDestination(row(target.url, true)).head("manifest.json")),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
    expect(target.hit).not.toHaveBeenCalled();
  });

  it("signs the complete managed probe with a temporary session without stored keys", async () => {
    const requests: { method?: string; path?: string; session?: string }[] = [];
    const server = createServer((req, res) => {
      requests.push({ method: req.method, path: req.url?.split("?")[0], session: req.headers["x-amz-security-token"] as string });
      req.resume();
      res.writeHead(200);
      res.end(req.method === "GET" ? "ok" : "");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const destination = resolveDestination({
      ...row(endpoint, false),
      accessKeyIdEnc: null,
      secretAccessKeyEnc: null,
      s3Credentials: async () => ({
        accessKeyId: "temporary", secretAccessKey: "secret", sessionToken: "ephemeral",
        expiration: new Date(Date.now() + 3600_000),
      }),
    });
    expect(await destination.preflight()).toEqual({ ok: true });
    expect(requests.map(item => item.method)).toEqual(["PUT", "GET", "DELETE"]);
    expect(requests.every(item => item.session === "ephemeral")).toBe(true);
    expect(requests[0].path).toMatch(/^\/test\/\.openship-probe-/);
    expect(new Set(requests.map(item => item.path)).size).toBe(1);
  });

  it("aborts an oversized, unfinished probe response and still removes the test object", async () => {
    const methods: string[] = [];
    const server = createServer((req, res) => {
      methods.push(req.method!);
      req.resume();
      res.writeHead(200);
      if (req.method === "GET") res.write("ok plus an unbounded response");
      else res.end();
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const destination = resolveDestination(row(url, false));
    await expect(destination.preflight()).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("invalid backup probe") });
    expect(methods).toEqual(["PUT", "GET", "DELETE"]);
  });

  it("keeps private object storage working for self-hosted operators", async () => {
    const target = await endpoint();
    await resolveDestination(row(target.url, false)).head("manifest.json");
    expect(target.hit).toHaveBeenCalledOnce();
  });

  it("rejects a hostname whose DNS changed to loopback before the actual S3 connection", async () => {
    const target = await endpoint();
    dns.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const url = target.url.replace("127.0.0.1", "storage.example.test");
    await expect(resolveDestination(row(url, true)).head("manifest.json")).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
    expect(target.hit).not.toHaveBeenCalled();
  });
});
