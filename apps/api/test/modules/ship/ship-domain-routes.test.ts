/**
 * /api/ship/domains through the real auth + permission chain (in-memory PGlite,
 * PAT bearer). Authentik's directory is faked at fetch; the ship-apps adapter
 * (GitHub reads and the `git publish` operation) is replaced at the module
 * boundary and records what would be published.
 */
import "./_env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { and, db, eq, schema } from "@repo/db";
import { flushAudit } from "@repo/platform/engine/lib/audit-emitter";
import { seedOwner } from "../audit/_harness";

const apps = vi.hoisted(() => ({
  values: "",
  reads: [] as string[],
  publishes: [] as Array<{ requestId: string; baseSha: string; title: string; description: string; file: string; content: string }>,
}));
vi.mock("../../../src/modules/ship/ship-apps", async (load) => {
  const real = await load<typeof import("../../../src/modules/ship/ship-apps")>();
  return {
    ...real,
    readShipFile: vi.fn(async (ctx: unknown, _location: unknown, file: string) => {
      apps.reads.push(file);
      return { baseSha: "a".repeat(40), content: apps.values, context: ctx };
    }),
    publishShipChange: vi.fn(async (ctx: unknown, _location: unknown, change: (typeof apps.publishes)[number]) => {
      apps.publishes.push(change);
      return {
        context: ctx,
        data: {
          branch: `openship/changes/${change.requestId}`,
          commitSha: "b".repeat(40),
          url: "https://github.com/acme/ship-apps/commit/b",
          pullRequestUrl: "https://github.com/acme/ship-apps/pull/9",
        },
      };
    }),
  };
});

const { shipRoutes } = await import("../../../src/modules/ship/ship.routes");
const { handleApiError } = await import("../../../src/middleware/error-handler");

const ISSUER = process.env.OIDC_ISSUER!;
const VALUES = "port: 8080\n\ndomain:\n  hosts:\n    - hello.custom.localhost\n";

function makeApp() {
  const app = new Hono();
  app.onError(handleApiError);
  app.route("/api/ship", shipRoutes);
  return app;
}

let directory: Record<string, Array<{ uid: string; groups: string[] }>>;
const fakeFetch = vi.fn(async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname === "/api/v3/core/users/") {
    const results = (directory[url.searchParams.get("email") ?? ""] ?? []).map((u) => ({
      uid: u.uid, is_active: true, groups_obj: u.groups.map((name) => ({ name })),
    }));
    return Response.json({ results });
  }
  throw new Error(`unexpected fetch ${url.href}`);
});

let seq = 0;
async function linkedOwner(groups: string[]) {
  const owner = await seedOwner();
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, owner.userId));
  const subject = `sub-domain-${owner.userId}-${seq++}`;
  await db.insert(schema.account).values({
    id: `acc_${subject}`, accountId: JSON.stringify([ISSUER, subject]), providerId: "oidc", userId: owner.userId,
  });
  directory[user.email] = [{ uid: subject, groups }];
  return owner;
}

async function auditRows(orgId: string, eventType: string) {
  await flushAudit();
  return db.select().from(schema.auditEvent)
    .where(and(eq(schema.auditEvent.organizationId, orgId), eq(schema.auditEvent.eventType, eventType)));
}

const post = (auth: Record<string, string>, body: unknown) =>
  makeApp().request("/api/ship/domains", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  directory = {};
  apps.values = VALUES;
  apps.reads = [];
  apps.publishes = [];
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("POST /api/ship/domains", () => {
  it("publishes a values.yaml change adding the host, based on the commit it read", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await post(owner.auth, { project: "demo", environment: "dev", service: "hello", host: "hello2.example.com" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({
      file: "ship/apps/demo/dev/hello/values.yaml",
      branch: "main",
      hosts: ["hello.custom.localhost", "hello2.example.com"],
      pullRequestUrl: "https://github.com/acme/ship-apps/pull/9",
    });
    expect(apps.reads).toEqual(["ship/apps/demo/dev/hello/values.yaml"]);
    expect(apps.publishes).toHaveLength(1);
    const [change] = apps.publishes;
    expect(change).toMatchObject({ baseSha: "a".repeat(40), file: "ship/apps/demo/dev/hello/values.yaml", title: "ship domain add hello hello2.example.com" });
    expect(change.content).toBe(VALUES + "    - hello2.example.com\n");
    expect(change.requestId).toMatch(/^ship-domain-[a-f0-9]{32}$/);
    const [row] = await auditRows(owner.orgId, "ship.domain.requested");
    expect(row).toMatchObject({ resourceId: "demo/dev/hello" });
    expect(row.after).toMatchObject({ host: "hello2.example.com", pullRequestUrl: "https://github.com/acme/ship-apps/pull/9" });
  });

  it("refuses a host that is already configured", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await post(owner.auth, { project: "demo", environment: "dev", service: "hello", host: "hello.custom.localhost" });
    expect(res.status).toBe(409);
    expect(apps.publishes).toHaveLength(0);
  });

  it("denies prod without ship-<project>-prod before touching ship-apps, and audits it", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await post(owner.auth, { project: "demo", environment: "prod", service: "hello", host: "x.example.com" });
    expect(res.status).toBe(403);
    expect(apps.reads).toHaveLength(0);
    expect(apps.publishes).toHaveLength(0);
    const [row] = await auditRows(owner.orgId, "ship.domain.denied");
    expect(row.after).toMatchObject({ host: "x.example.com", reason: "no-group" });
  });

  it.each([
    { host: "https://x.example.com" },
    { host: "*.example.com" },
    { host: "x.example.com", environment: "dev-x" },
    { host: "x.example.com", service: "Hello" },
  ])("rejects invalid input %o", async (override) => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await post(owner.auth, { project: "demo", environment: "dev", service: "hello", ...override });
    expect(res.status).toBe(400);
    expect(apps.publishes).toHaveLength(0);
  });
});

describe("GET /api/ship/domains", () => {
  it("lists the configured custom hosts", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await makeApp().request("/api/ship/domains?project=demo&environment=dev&service=hello", { headers: owner.auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hosts: ["hello.custom.localhost"], file: "ship/apps/demo/dev/hello/values.yaml" });
  });

  it("denies another project", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await makeApp().request("/api/ship/domains?project=billing&environment=dev&service=api", { headers: owner.auth });
    expect(res.status).toBe(403);
    expect(apps.reads).toHaveLength(0);
  });
});
