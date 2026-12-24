import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * The self-app's own custom domain must be provisioned on BOTH install methods.
 *
 * Compose used to be skipped here — it registered `byo` plus a "add it from the
 * Domains tab" warning — on the belief that self-register would install and take
 * over the HOST's OpenResty and fight the container edge. It doesn't: with
 * OPENSHIP_EDGE_MODE=docker the api's `ensureSelfEdgeInfra` returns early and
 * installs nothing, then routes + certs through the edge CONTAINER. The wizard
 * that collects a hostname, prints the DNS record, and promises automatic HTTPS
 * has to actually request it.
 */

const h = vi.hoisted(() => ({
  posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  bootstrap: vi.fn(async () => ({ ok: true, message: "created" })),
  /** Extra self-register response fields (e.g. a provisioning `sessionId`). */
  selfRegisterData: {} as Record<string, unknown>,
  /** Raw SSE body served for the provisioning stream, or null = unreachable. */
  stream: null as string | null,
}));

vi.mock("../../src/lib/loopback-api", () => ({
  internalPost: async (_port: string, path: string, body: Record<string, unknown>) => {
    h.posts.push({ path, body });
    return { ok: true, data: { url: "https://ops.example.com", ...h.selfRegisterData } };
  },
  waitHealthy: async () => true,
  bootstrapAdmin: h.bootstrap,
  internalFetch: async () =>
    h.stream === null
      ? { kind: "unreachable", detail: "not stubbed" }
      : { kind: "response", res: new Response(h.stream) },
}));

const sse = (...frames: Array<[event: string, data: unknown]>) =>
  frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

import { headlessProvision, provisionInstanceDomain } from "../../src/lib/instance-provision";

const inputs = {
  admin: { email: "a@b.com", name: "a", password: "supersecret" },
  domain: { kind: "custom" as const, hostname: "ops.example.com", acmeEmail: "a@b.com", edge: "takeover" as const },
};

const selfRegister = () => h.posts.find((p) => p.path === "/api/system/self-register");

beforeEach(() => {
  h.posts = [];
  h.bootstrap.mockClear();
  h.selfRegisterData = {};
  h.stream = null;
});

describe("headlessProvision — self-app custom domain", () => {
  it("can register a managed domain without creating or resetting an existing admin", async () => {
    const result = await provisionInstanceDomain({ port: "4000", dashPort: "3001", domain: inputs.domain });
    expect(result.domainRegistered).toBe(true);
    expect(h.bootstrap).not.toHaveBeenCalled();
    expect(h.posts.map(post => post.path)).toEqual(["/api/system/self-register"]);
  });
  it("requests the custom domain on COMPOSE (container edge issues the cert)", async () => {
    const res = await headlessProvision({ port: "4000", dashPort: "3001", inputs, method: "compose" });

    expect(selfRegister()?.body.domainType).toBe("custom");
    expect(selfRegister()?.body.hostname).toBe("ops.example.com");
    expect(selfRegister()?.body.dashPort).toBe(3001);
    // The old behavior: byo + "not auto-provisioned" warning. Neither may return.
    expect(selfRegister()?.body.domainType).not.toBe("byo");
    expect(res.warnings.join(" ")).not.toMatch(/not auto-provisioned/i);
    expect(res.liveUrl).toBe("https://ops.example.com");
  });

  it("sends the identical request on BARE", async () => {
    await headlessProvision({ port: "4000", dashPort: "3001", inputs, method: "bare" });
    expect(selfRegister()?.body.domainType).toBe("custom");
    expect(selfRegister()?.body.edgeTakeover).toBe(true);
    expect(selfRegister()?.body.edgeMigrate).toBe(false);
  });
});

describe("provisionInstanceDomain — custom domain certificate (#1019)", () => {
  const provision = () =>
    provisionInstanceDomain({ port: "4000", dashPort: "3001", domain: inputs.domain });

  beforeEach(() => {
    h.selfRegisterData = { sessionId: "sess_1" };
  });

  it("reports no HTTPS error when the certificate session completes", async () => {
    h.stream = sse(
      ["log", { message: "Certificate issued", level: "info" }],
      ["complete", { status: "completed" }],
      ["end", { status: "completed" }],
    );
    const result = await provision();
    expect(result.httpsError).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });

  it("turns a failed certificate session into a hard HTTPS error, not a warning", async () => {
    h.stream = sse(
      ["log", { message: "Host port 3001 is already reserved on local", level: "error" }],
      ["complete", { status: "failed" }],
      ["end", { status: "failed" }],
    );
    const result = await provision();
    expect(result.httpsError).toBe(
      "HTTPS certificate for ops.example.com was not issued: Host port 3001 is already reserved on local",
    );
    expect(result.warnings.join(" ")).not.toMatch(/certificate/i);
  });

  it("does not read an `end` without a completed status as success", async () => {
    // A session evicted or removed mid-flight closes with `end` and no status.
    h.stream = sse(["end", { message: "Session removed" }]);
    expect((await provision()).httpsError).toBe("HTTPS certificate for ops.example.com was not issued");
  });

  it("fails when the provisioning stream cannot be reached", async () => {
    h.stream = null;
    expect((await provision()).httpsError).toMatch(/was not issued/);
  });
});
