import { Value } from "@sinclair/typebox/value";
import { ProjectDetailsSchema } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// domain.ts uses the named SDK operations (no local login guard); the config
// seam supplies the base URL + token, caps is stubbed self-hosted.
const h = vi.hoisted(() => ({ token: "tok" as string | null }));
vi.mock("../../src/lib/config", () => ({
  getApiUrl: () => "http://api.test",
  getToken: () => h.token,
}));
vi.mock("../../src/lib/caps", () => ({
  fetchCaps: async () => ({ selfHosted: true }),
  requireSelfHost: () => {},
}));

import { domainCommand } from "../../src/commands/domain";
import { setJsonMode } from "../../src/lib/output";
import { runCommand, stubFetch, type FetchStub } from "../helpers/harness";
import { domainFixture } from "../../../../packages/contracts/test/fixtures";

const API = "http://api.test/api";

const projectInfo = Value.Create(ProjectDetailsSchema);
projectInfo.project.port = 3000;
projectInfo.project.options.hasServer = true;
projectInfo.project.options.workloadType = "web";
projectInfo.project.options.productionPort = "3000";

let fetchStub: FetchStub;
beforeEach(() => {
  h.token = "tok";
});
afterEach(() => {
  fetchStub?.restore();
  setJsonMode(false);
});

// ─── list ────────────────────────────────────────────────────────────────────

describe("openship domain list", () => {
  const DOMAINS = [
    { ...domainFixture("d1"), hostname: "app.example.com", domainType: "primary", isPrimary: true, verified: true, status: "active", sslStatus: "issued" },
    { ...domainFixture("d2"), hostname: "www.example.com", verified: false, status: "pending" },
  ];

  it("GETs /domains for the project and tabulates the rows", async () => {
    fetchStub = stubFetch(() => ({ json: { data: DOMAINS } }));
    const { out, code } = await runCommand(domainCommand, ["list", "-p", "prj 1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0].method).toBe("GET");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains?projectId=prj%201`); // project id is URL-encoded
    expect(out).toContain("app.example.com");
    expect(out).toContain("d2");
  });

  it("emits the raw rows as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: { data: DOMAINS } }));
    const { out } = await runCommand(domainCommand, ["list", "-p", "prj1"]);
    expect(JSON.parse(out)).toEqual(DOMAINS);
  });

  it("renders an empty table when the project has no domains", async () => {
    fetchStub = stubFetch(() => ({ json: { data: [] } })); // the API always returns a data array, empty when none
    const { code } = await runCommand(domainCommand, ["list", "-p", "prj1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls).toHaveLength(1);
  });
});

// ─── add ─────────────────────────────────────────────────────────────────────

describe("openship domain add", () => {
  const ADDED = {
    data: domainFixture("d9"),
    records: { mode: "selfhosted", records: [{ type: "CNAME", host: "app", name: "app.example.com", value: "edge.example.net" }] },
  };

  it("POSTs the hostname to /domains and points the user at verify", async () => {
    fetchStub = stubFetch((request) => request.url.endsWith("/info")
      ? { json: { data: projectInfo } }
      : request.method === "PATCH"
        ? { json: { data: projectInfo.project } }
        : { status: 201, json: ADDED });
    const { err, code } = await runCommand(domainCommand, ["add", "app.example.com", "-p", "prj1"]);
    expect(code).toBe(0);
    const creation = fetchStub.calls.find(call => call.method === "POST")!;
    expect(creation.url).toBe(`${API}/domains`);
    expect(creation.body).toEqual({ projectId: "prj1", hostname: "app.example.com", isPrimary: false });
    expect(err).toContain("openship domain verify d9"); // next-step hint names the new id
  });

  it("sets isPrimary when --primary is passed", async () => {
    fetchStub = stubFetch((request) => request.url.endsWith("/info")
      ? { json: { data: projectInfo } }
      : request.method === "PATCH"
        ? { json: { data: projectInfo.project } }
        : { status: 201, json: ADDED });
    await runCommand(domainCommand, ["add", "app.example.com", "-p", "prj1", "--primary"]);
    expect(fetchStub.calls.find(call => call.method === "POST")!.body).toMatchObject({ isPrimary: true });
  });

  it("emits the domain and its DNS records as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch((request) => request.url.endsWith("/info")
      ? { json: { data: projectInfo } }
      : request.method === "PATCH"
        ? { json: { data: projectInfo.project } }
        : { status: 201, json: ADDED });
    const { out } = await runCommand(domainCommand, ["add", "app.example.com", "-p", "prj1"]);
    expect(JSON.parse(out)).toEqual({ domain: ADDED.data, records: ADDED.records });
  });
});

// ─── preview (no changes saved) ──────────────────────────────────────────────

describe("openship domain preview", () => {
  const PREVIEW = { data: { mode: "cloud", records: [{ type: "TXT", host: "_openship", name: "_openship.example.com", value: "verify=abc" }] } };

  it("POSTs the hostname to /domains/preview and prints the record table", async () => {
    fetchStub = stubFetch(() => ({ json: PREVIEW }));
    const { out, err, code } = await runCommand(domainCommand, ["preview", "app.example.com"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/preview`);
    expect(fetchStub.calls[0].body).toEqual({ hostname: "app.example.com" });
    expect(err).toContain("DNS mode: cloud");
    expect(out).toContain("verify=abc");
  });

  it("emits the records result as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: PREVIEW }));
    const { out } = await runCommand(domainCommand, ["preview", "app.example.com"]);
    expect(JSON.parse(out)).toEqual(PREVIEW.data);
  });
});

// ─── verify (apiRaw: 200 verified vs 422 not-propagated-yet) ──────────────────

describe("openship domain verify", () => {
  it("reports a verified domain and exits 0", async () => {
    fetchStub = stubFetch(() => ({ json: { verified: true, cnameVerified: true, txtVerified: true, message: "Domain verified" } }));
    const { err, code } = await runCommand(domainCommand, ["verify", "d1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/verify`);
    expect(err).toContain("route/CNAME: ok");
    expect(err).toContain("TXT: ok");
  });

  it("treats a 422 (DNS not propagated) as not-verified and exits 1 without throwing", async () => {
    fetchStub = stubFetch(() => ({ status: 422, json: { verified: false, cnameVerified: false, txtVerified: true } }));
    const { err, code } = await runCommand(domainCommand, ["verify", "d1"]);
    expect(code).toBe(1); // the whole point of the command: unverified is a failure exit
    expect(fetchStub.calls).toHaveLength(1); // 422 is handled, not surfaced as an error before the request
    expect(err).toContain("route/CNAME: missing");
  });

  it("prints the raw result and exits 1 in JSON mode when unverified", async () => {
    setJsonMode(true);
    const body = { verified: false, cnameVerified: false, txtVerified: false };
    fetchStub = stubFetch(() => ({ status: 422, json: body }));
    const { out, code } = await runCommand(domainCommand, ["verify", "d1"]);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toEqual(body);
  });

  it("surfaces a non-422 error (e.g. 500) and exits 1", async () => {
    fetchStub = stubFetch(() => ({ status: 500, json: { error: "verifier crashed" } }));
    const { err, code } = await runCommand(domainCommand, ["verify", "d1"]);
    expect(code).toBe(1);
    expect(err).toContain("verifier crashed");
  });

  it.each([
    { json: false, status: "failed", code: 1 },
    { json: true, status: "failed", code: 1 },
    { json: false, status: "completed", code: 0 },
    { json: true, status: "completed", code: 0 },
  ])(
    "follows one $status verification stream in JSON=$json and exits $code",
    async ({ json, status, code }) => {
      setJsonMode(json);
      const data = { type: "complete", status };
      fetchStub = stubFetch(() => ({
        text: `event: complete\ndata: ${JSON.stringify(data)}\n\n`,
        headers: { "Content-Type": "text/event-stream" },
      }));
      const result = await runCommand(domainCommand, ["verify", "d1", "--follow"]);
      expect(result.code, result.err).toBe(code);
      expect(fetchStub.calls).toHaveLength(1);
      expect(fetchStub.calls[0]).toMatchObject({
        method: "POST",
        url: `${API}/domains/d1/verify/stream`,
      });
      if (json) expect(JSON.parse(result.out)).toEqual({ event: "complete", data });
      else expect(result.out).toBe(`complete: ${JSON.stringify(data)}\n`);
      if (code === 1) expect(result.err).toContain("did not complete successfully");
      else expect(result.err).not.toContain("did not complete successfully");
    },
  );

  it.each([false, true])(
    "does not treat a dropped verification stream as success (json=%s)",
    async (json) => {
      setJsonMode(json);
      const data = { type: "log", message: "Checking DNS" };
      fetchStub = stubFetch(() => ({
        text: `event: log\ndata: ${JSON.stringify(data)}\n\n`,
        headers: { "Content-Type": "text/event-stream" },
      }));
      const result = await runCommand(domainCommand, ["verify", "d1", "--follow"]);
      expect(result.code, result.err).toBe(1);
      expect(fetchStub.calls).toHaveLength(1);
      expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/verify/stream`);
      expect(result.err).toContain("before completion was confirmed");
      if (json) expect(JSON.parse(result.out)).toEqual({ event: "log", data });
      else expect(result.out).toBe(`log: ${JSON.stringify(data)}\n`);
    },
  );
});

// ─── primary ─────────────────────────────────────────────────────────────────

describe("openship domain primary", () => {
  const PRIMARY = { data: { ...domainFixture("d1"), isPrimary: true } };

  it("POSTs /domains/:id/primary", async () => {
    fetchStub = stubFetch(() => ({ json: PRIMARY }));
    const { code } = await runCommand(domainCommand, ["primary", "d1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/primary`);
  });

  it("emits the updated domain as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: PRIMARY }));
    const { out } = await runCommand(domainCommand, ["primary", "d1"]);
    expect(JSON.parse(out)).toEqual(PRIMARY.data);
  });
});

// ─── records ─────────────────────────────────────────────────────────────────

describe("openship domain records", () => {
  const RECORDS = { data: { mode: "selfhosted", records: [{ type: "A", host: "@", name: "example.com", value: "203.0.113.5" }] } };

  it("GETs the existing DNS records for a domain", async () => {
    fetchStub = stubFetch(() => ({ json: RECORDS }));
    const { out, err, code } = await runCommand(domainCommand, ["records", "d1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("GET");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/records`);
    expect(err).toContain("DNS mode: selfhosted");
    expect(out).toContain("203.0.113.5");
  });

  it("emits the records result as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: RECORDS }));
    const { out } = await runCommand(domainCommand, ["records", "d1"]);
    expect(JSON.parse(out)).toEqual(RECORDS.data);
  });
});

// ─── renew (reissue SSL) ─────────────────────────────────────────────────────

describe("openship domain renew", () => {
  const SSL = { data: { domain: "app.example.com", sslStatus: "issued", issuer: "Let's Encrypt", expiresAt: "2026-10-01" } };

  it("POSTs /domains/:id/renew and prints the certificate status", async () => {
    fetchStub = stubFetch(() => ({ json: SSL }));
    const { err, code } = await runCommand(domainCommand, ["renew", "d1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/renew`);
    expect(err).toContain("status:  issued");
  });

  it("emits the SSL result as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: SSL }));
    const { out } = await runCommand(domainCommand, ["renew", "d1"]);
    expect(JSON.parse(out)).toEqual(SSL.data);
  });
});

// ─── verify-ssl (recheck only, no reissue) ───────────────────────────────────

describe("openship domain verify-ssl", () => {
  it("POSTs /domains/:id/verify-ssl and exits 0 when the cert is valid", async () => {
    fetchStub = stubFetch(() => ({ json: { data: { domain: "app.example.com", sslStatus: "valid", verified: true } } }));
    const { err, code } = await runCommand(domainCommand, ["verify-ssl", "d1"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/d1/verify-ssl`);
    expect(err).toContain("status:  valid");
  });

  it("exits 1 when the certificate is not valid yet", async () => {
    fetchStub = stubFetch(() => ({ json: { data: { domain: "app.example.com", sslStatus: "pending", verified: false } } }));
    const { code } = await runCommand(domainCommand, ["verify-ssl", "d1"]);
    expect(code).toBe(1);
  });

  it("prints the certificate result and exits 1 in JSON mode when invalid", async () => {
    setJsonMode(true);
    const data = { domain: "app.example.com", sslStatus: "pending", verified: false };
    fetchStub = stubFetch(() => ({ json: { data } }));
    const { out, code } = await runCommand(domainCommand, ["verify-ssl", "d1"]);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toEqual(data);
  });
});

// ─── renew-all (org-wide) ────────────────────────────────────────────────────

describe("openship domain renew-all", () => {
  const RESULT = {
    data: { renewed: 2, results: [
      { domain: "a.example.com", status: "renewed" },
      { domain: "b.example.com", status: "failed", error: "rate limited" },
    ] },
  };

  it("POSTs /domains/renew-all and tabulates the per-domain results", async () => {
    fetchStub = stubFetch(() => ({ json: RESULT }));
    const { out, code } = await runCommand(domainCommand, ["renew-all"]);
    expect(code).toBe(0);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(fetchStub.calls[0].url).toBe(`${API}/domains/renew-all`);
    expect(out).toContain("b.example.com");
    expect(out).toContain("rate limited");
  });

  it("notes when nothing needed renewal", async () => {
    fetchStub = stubFetch(() => ({ json: { data: { renewed: 0, results: [] } } }));
    const { err, code } = await runCommand(domainCommand, ["renew-all"]);
    expect(code).toBe(0);
    expect(err).toContain("Nothing needed renewal");
  });

  it("emits the renew-all result as JSON in json mode", async () => {
    setJsonMode(true);
    fetchStub = stubFetch(() => ({ json: RESULT }));
    const { out } = await runCommand(domainCommand, ["renew-all"]);
    expect(JSON.parse(out)).toEqual(RESULT.data);
  });
});

// ─── auth + error handling (shared across subcommands) ───────────────────────

describe("openship domain error + auth handling", () => {
  it("surfaces the API {error} message and exits 1", async () => {
    fetchStub = stubFetch(() => ({ status: 500, json: { error: "db down" } }));
    const { err, code } = await runCommand(domainCommand, ["list", "-p", "prj1"]);
    expect(code).toBe(1);
    expect(err).toContain("db down");
  });

  it("sends the bearer token when logged in", async () => {
    fetchStub = stubFetch(() => ({ json: { data: [] } }));
    await runCommand(domainCommand, ["list", "-p", "prj1"]);
    expect(fetchStub.calls[0].headers.authorization).toBe("Bearer tok");
  });

  it("still issues the request unauthenticated when logged out (domain has no pre-flight login guard)", async () => {
    // Unlike `server`/`mail`, domain.ts does not short-circuit on a missing
    // token — it sends the request with no Authorization header and lets the
    // API reject it. Pin that so adding a pre-flight guard is a deliberate change.
    h.token = null;
    fetchStub = stubFetch(() => ({ status: 401, json: { error: "unauthorized" } }));
    const { err, code } = await runCommand(domainCommand, ["list", "-p", "prj1"]);
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0].headers.authorization).toBeUndefined();
    expect(code).toBe(1);
    expect(err).toContain("unauthorized");
  });
});
