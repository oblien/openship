import "../mail/_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Include www" claims a SECOND hostname, so the DNS Records panel has to show
 * ITS record too. It didn't: `previewRecords` was called with only the hostname,
 * `includeWww` was never threaded, and the effect didn't even depend on the
 * toggle — so the user turned www on, saw a lone apex record, and had no idea why
 * www never resolved.
 */

const domainRepo = vi.hoisted(() => ({
  create: vi.fn(),
  findByHostname: vi.fn(),
  setPrimary: vi.fn(),
  update: vi.fn(),
}));

const resolveSelectedServer = vi.hoisted(() => vi.fn());
vi.mock("@repo/db", () => ({
  repos: { domain: domainRepo, project: { findById: vi.fn() }, server: { findLocal: vi.fn(), getInOrganization: resolveSelectedServer } },
  normalizeRoutingFields: vi.fn(),
}));

let platformTarget: "local" | "cloud" = "local";
const cloudVerifyDomain = vi.fn();

vi.mock("../../../src/lib/controller-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({
      target: platformTarget,
      runtime: { name: "docker" },
      routing: { verifyDomain: cloudVerifyDomain },
    }),
  };
});

const managed = vi.hoisted(() => ({ workspace: vi.fn(), verify: vi.fn(), selected: vi.fn() }));
vi.mock("@repo/platform/engine/lib/cloud-workspace-scope", () => ({
  cloudBillingOwner: managed.workspace,
  workspaceForServer: managed.selected,
}));
vi.mock("@repo/platform/engine/lib/openship-cloud", () => ({
  getNamespaceClient: vi.fn(async () => ({ client: { domain: { verify: managed.verify } } })),
}));

vi.mock("@repo/platform/engine/modules/domains/domain-edge-ipv6", () => ({
  resolveDomainEdgeIpv6: vi.fn().mockResolvedValue(null),
}));
vi.mock("@repo/platform/engine/lib/server-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/platform/engine/lib/server-target")>()),
  resolveInstancePublicIp: vi.fn().mockResolvedValue("203.0.113.10"),
}));

const { previewRecords } = await import("@repo/platform/engine/modules/domains/domain.service");

beforeEach(() => {
  vi.clearAllMocks();
  platformTarget = "local";
  managed.workspace.mockResolvedValue({ workspaceId: null });
  managed.selected.mockResolvedValue({ workspace: null, server: { purpose: "deployment" } });
  cloudVerifyDomain.mockResolvedValue({
    requiredRecords: { cname: { target: "edge.opsh.io" } },
  });
  resolveSelectedServer.mockResolvedValue({ purpose: "deployment", id: "server_remote", sshHost: "198.51.100.42" });
});

describe("previewRecords — self-hosted", () => {
  it("returns only the apex A record when www is off", async () => {
    const { mode, records } = await previewRecords("freshs.hekai.org", "org_1", false);
    expect(mode).toBe("selfhosted");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: "A", host: "freshs", name: "freshs.hekai.org" });
  });

  it("uses the selected remote Docker server for a pre-deploy preview (#663)", async () => {
    const { records } = await previewRecords(
      "app.example.com",
      "org_1",
      false,
      "server_remote",
    );
    expect(resolveSelectedServer).toHaveBeenCalledWith("server_remote", "org_1");
    expect(records[0]).toMatchObject({ type: "A", value: "198.51.100.42" });
  });

  it("adds the www A record when the toggle is on", async () => {
    const { records } = await previewRecords("freshs.hekai.org", "org_1", true);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      type: "A",
      host: "www.freshs",
      name: "www.freshs.hekai.org",
    });
    // Same box → same value, so both rows point at the server.
    expect(records[1]!.value).toBe(records[0]!.value);
  });

  it("uses @ / www for an apex domain", async () => {
    const { records } = await previewRecords("hekai.org", "org_1", true);
    expect(records.map((r) => r.host)).toEqual(["@", "www"]);
    expect(records.map((r) => r.name)).toEqual(["hekai.org", "www.hekai.org"]);
  });

  // Guards the "never stacks www on www" rule the add path already enforces.
  it("does not stack www on a hostname that is already www", async () => {
    const { records } = await previewRecords("www.hekai.org", "org_1", true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ name: "www.hekai.org" });
  });
});

describe("previewRecords — cloud", () => {
  it("returns the apex CNAME + ownership TXT when www is off", async () => {
    platformTarget = "cloud";
    const { mode, records } = await previewRecords("freshs.hekai.org");
    expect(mode).toBe("cloud");
    expect(records.map((r) => r.type)).toEqual(["CNAME", "TXT"]);
  });

  it("adds a CNAME AND its own TXT for www (the shared edge verifies each name)", async () => {
    platformTarget = "cloud";
    const { records } = await previewRecords("freshs.hekai.org", undefined, true);
    expect(records.map((r) => r.type)).toEqual(["CNAME", "TXT", "CNAME", "TXT"]);
    expect(records[2]).toMatchObject({ name: "www.freshs.hekai.org", value: "edge.opsh.io" });
    expect(records[3]).toMatchObject({
      type: "TXT",
      name: "_openship-challenge.www.freshs.hekai.org",
    });
    // Each hostname proves ownership with its OWN token.
    expect(records[3]!.value).not.toBe(records[1]!.value);
  });

  it("checks each hostname under the selected managed server and lists one shared proof", async () => {
    platformTarget = "cloud";
    managed.selected.mockResolvedValue({ workspace: { id: "ws-selected" } });
    managed.verify.mockImplementation(async ({ domain }: { domain: string }) => ({
      verified: false, cname: false, ownership: false,
      required_records: {
        cname: { host: domain, target: "edge.opsh.io" },
        txt: { host: "_opsh.hekai.org", value: "verify=namespace" },
      },
    }));
    const result = await previewRecords("hekai.org", "org_1", true, "server-selected");
    expect(managed.selected).toHaveBeenCalledWith("org_1", "server-selected");
    expect(managed.workspace).not.toHaveBeenCalled();
    expect(managed.verify.mock.calls).toEqual([[{ domain: "hekai.org" }], [{ domain: "www.hekai.org" }]]);
    expect(result.records.map(({ type, name }) => [type, name])).toEqual([
      ["CNAME", "hekai.org"], ["TXT", "_opsh.hekai.org"], ["CNAME", "www.hekai.org"],
    ]);
  });

  it("shows the selected connected server and each hostname's own proof in Cloud", async () => {
    platformTarget = "cloud";
    managed.selected.mockResolvedValue({ workspace: null, server: { id: "ssh-server", sshHost: "93.184.216.34", purpose: "deployment" } });
    const result = await previewRecords("hekai.org", "org_1", true, "ssh-server");
    expect(result.mode).toBe("selfhosted");
    expect(result.records.map(({ type, name }) => [type, name])).toEqual([
      ["A", "hekai.org"], ["TXT", "_openship-challenge.hekai.org"],
      ["A", "www.hekai.org"], ["TXT", "_openship-challenge.www.hekai.org"],
    ]);
    expect(result.records[1]!.value).not.toBe(result.records[3]!.value);
    expect(managed.verify).not.toHaveBeenCalled();
    expect(cloudVerifyDomain).not.toHaveBeenCalled();
  });
});

// The application seams moved with the shared engine.
vi.mock("@repo/platform/engine/lib/platform-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({
      target: platformTarget,
      runtime: { name: "docker" },
      routing: { verifyDomain: cloudVerifyDomain },
    }),
  };
});

vi.mock("@repo/platform/engine/lib/resource-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({
      target: platformTarget,
      runtime: { name: "docker" },
      routing: { verifyDomain: cloudVerifyDomain },
    }),
  };
});
