/**
 * /api/ship through the real auth + permission chain (in-memory PGlite, PAT
 * bearer). Authentik's directory and Loki are faked at the fetch boundary.
 */
import "./_env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { and, db, eq, schema, repos } from "@repo/db";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { flushAudit } from "@repo/platform/engine/lib/audit-emitter";
import { shipRoutes } from "../../../src/modules/ship/ship.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { seedOwner } from "../audit/_harness";

const ISSUER = process.env.OIDC_ISSUER!;

function makeApp() {
  const app = new Hono();
  app.onError(handleApiError);
  app.route("/api/ship", shipRoutes);
  return app;
}

interface DirectoryEntry { uid: string; is_active: boolean; groups: string[] }
let directory: Record<string, DirectoryEntry[]>;
let lokiCalls: URL[];
let lokiResult: unknown;

const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === "https://auth.example.test" && url.pathname === "/api/v3/core/users/") {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ak-directory-token");
    const results = (directory[url.searchParams.get("email") ?? ""] ?? []).map((u) => ({
      uid: u.uid, is_active: u.is_active, groups_obj: u.groups.map((name) => ({ name })),
    }));
    return Response.json({ pagination: { count: results.length }, results });
  }
  if (url.origin === "http://loki.test:3100" && url.pathname === "/loki/api/v1/query_range") {
    lokiCalls.push(url);
    return Response.json(lokiResult);
  }
  throw new Error(`unexpected fetch ${url.href}`);
});

let seq = 0;
async function linkedOwner(groups: string[], options: { active?: boolean; link?: boolean } = {}) {
  const owner = await seedOwner();
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, owner.userId));
  const subject = `sub-${owner.userId}-${seq++}`;
  if (options.link !== false)
    await db.insert(schema.account).values({
      id: `acc_${subject}`, accountId: JSON.stringify([ISSUER, subject]), providerId: "oidc", userId: owner.userId,
    });
  directory[user.email] = [
    { uid: "someone-else", is_active: true, groups: ["ship-demo", "ship-demo-prod"] },
    { uid: subject, is_active: options.active ?? true, groups },
  ];
  return owner;
}

async function auditRows(orgId: string, eventType: string) {
  await flushAudit();
  return db.select().from(schema.auditEvent)
    .where(and(eq(schema.auditEvent.organizationId, orgId), eq(schema.auditEvent.eventType, eventType)));
}

beforeEach(() => {
  directory = {};
  lokiCalls = [];
  lokiResult = {
    status: "success",
    data: {
      resultType: "streams",
      result: [
        { stream: { namespace: "ship-demo-dev", app: "hello", pod: "hello-b", container: "app" },
          values: [["1796990400000000003", "third"], ["1796990400000000001", "first"]] },
        { stream: { namespace: "ship-demo-dev", app: "hello", pod: "hello-a", container: "app" },
          values: [["1796990400000000002", "second"]] },
      ],
    },
  };
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("GET /api/ship/logs", () => {
  it("returns the service's lines, oldest first, from a server-built selector", async () => {
    const owner = await linkedOwner(["ship-demo", "openship-users"]);
    const res = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello&since=2h&limit=50", { headers: owner.auth });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.query).toBe('{namespace="ship-demo-dev", app="hello"}');
    expect(body.lines.map((l: { line: string }) => l.line)).toEqual(["first", "second", "third"]);
    expect(body.lines[1]).toMatchObject({ pod: "hello-a", container: "app", ts: "1796990400000000002" });
    expect(lokiCalls).toHaveLength(1);
    expect(lokiCalls[0].searchParams.get("query")).toBe('{namespace="ship-demo-dev", app="hello"}');
    expect(lokiCalls[0].searchParams.get("limit")).toBe("50");
    expect(lokiCalls[0].searchParams.get("direction")).toBe("backward");
    const end = BigInt(lokiCalls[0].searchParams.get("end")!);
    expect(end - BigInt(lokiCalls[0].searchParams.get("start")!)).toBe(7_200_000_000_000n);

    const [row] = await auditRows(owner.orgId, "ship.logs.read");
    expect(row).toMatchObject({ actorUserId: owner.userId, resourceType: "ship_service", resourceId: "demo/dev/hello" });
    expect(row.after).toMatchObject({ lines: 3, limit: 50 });
  });

  it("denies prod without ship-<project>-prod and records the denial", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await makeApp().request("/api/ship/logs?project=demo&environment=prod&service=hello", { headers: owner.auth });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain("ship-demo-prod");
    expect(lokiCalls).toHaveLength(0);
    const [row] = await auditRows(owner.orgId, "ship.logs.denied");
    expect(row).toMatchObject({ resourceId: "demo/prod/hello" });
    expect(row.after).toMatchObject({ reason: "no-group" });
  });

  it("denies another project", async () => {
    const owner = await linkedOwner(["ship-demo", "ship-demo-prod"]);
    const res = await makeApp().request("/api/ship/logs?project=billing&environment=dev&service=api", { headers: owner.auth });
    expect(res.status).toBe(403);
    expect(lokiCalls).toHaveLength(0);
  });

  it("denies accounts not linked to Authentik, deactivated users and email/uid mismatches", async () => {
    const unlinked = await linkedOwner(["ship-demo"], { link: false });
    const r1 = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello", { headers: unlinked.auth });
    expect(r1.status).toBe(403);
    expect((await r1.json()).code).toBe("SHIP_NOT_LINKED");

    const inactive = await linkedOwner(["ship-demo"], { active: false });
    const r2 = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello", { headers: inactive.auth });
    expect(r2.status).toBe(403);

    const moved = await linkedOwner(["ship-demo"]);
    const [user] = await db.select().from(schema.user).where(eq(schema.user.id, moved.userId));
    directory[user.email] = directory[user.email].filter((u) => u.uid === "someone-else");
    const r3 = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello", { headers: moved.auth });
    expect(r3.status).toBe(403);
    expect(lokiCalls).toHaveLength(0);
  });

  it("refuses scoped tokens", async () => {
    const owner = await linkedOwner(["ship-demo"]);
    const pat = mintPatToken();
    await repos.personalAccessToken.create({
      userId: owner.userId, organizationId: owner.orgId, name: "scoped", tokenPrefix: pat.tokenPrefix,
      tokenHash: pat.tokenHash, readOnly: true, scoped: true, expiresAt: null,
    });
    const res = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello", {
      headers: { Authorization: `Bearer ${pat.token}` },
    });
    // Openship's permission layer already refuses it (IDOR-safe 404) before Ship runs.
    expect(res.status).toBe(404);
    expect(lokiCalls).toHaveLength(0);
  });

  it.each([
    'project=demo&environment=dev&service=hello"}%20or%20{namespace=~".%2B',
    'project=demo",namespace=~".%2B&environment=dev&service=hello',
    "project=demo&environment=dev-x&service=hello",
    "project=demo&environment=dev&service=hello&since=30d",
    "project=demo&environment=dev&service=hello&limit=100000",
    "project=demo&environment=dev",
  ])("rejects widened or invalid input (%s)", async (query) => {
    const owner = await linkedOwner(["ship-demo"]);
    const res = await makeApp().request(`/api/ship/logs?${query}`, { headers: owner.auth });
    expect(res.status).toBe(400);
    expect(lokiCalls).toHaveLength(0);
  });

  it("requires authentication", async () => {
    const res = await makeApp().request("/api/ship/logs?project=demo&environment=dev&service=hello");
    expect(res.status).toBe(401);
  });
});

describe("GET /api/ship/access", () => {
  it("lists the caller's Ship scopes", async () => {
    const owner = await linkedOwner(["ship-demo", "ship-demo-prod", "argocd-admins"]);
    const res = await makeApp().request("/api/ship/access", { headers: owner.auth });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scopes).toEqual([
      { project: "demo", environments: "non-prod", group: "ship-demo" },
      { project: "demo", environments: "prod", group: "ship-demo-prod" },
    ]);
  });
});
