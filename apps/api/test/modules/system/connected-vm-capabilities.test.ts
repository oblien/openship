import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import {
  presentFirewall,
  serverFirewall,
} from "@repo/platform/engine/modules/system/server-firewall";
import { withComponentProvisioning } from "@repo/platform/engine/modules/system/server-provisioning";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  connect: vi.fn(),
  read: vi.fn(),
  dispose: vi.fn(),
  authorize: vi.fn(),
  execution: vi.fn(),
  ssh: vi.fn(),
  local: vi.fn(),
  lock: vi.fn(),
  active: vi.fn(),
}));
vi.mock("@repo/db", () => ({ repos: { server: { getInOrganization: h.get } } }));
vi.mock("@repo/platform/engine/lib/connected-oblien-vm", () => ({ connectedOblienVm: h.connect }));
vi.mock("@repo/platform/engine/modules/system/server-access", () => ({
  assertServerExecution: h.execution,
  requireConnectedServer: h.ssh,
}));
vi.mock("@repo/platform/engine/lib/authorization", () => ({
  authorization: { authorize: h.authorize },
}));
vi.mock("@repo/platform/engine/lib/box-org", () => ({ isLocalHostRow: h.local }));
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({ tryWithProvisionLock: h.lock }));
vi.mock("@repo/platform/engine/modules/system/setup-session", () => ({
  getActiveSetupSession: h.active,
}));

const ctx = { organizationId: "org-a" } as ExecutionContext;
const row = {
  id: "server",
  organizationId: "org-a",
  oblienVmId: "vm-a",
  oblienCredentialId: "credential-a",
  workspaceId: null,
};
const rules = {
  version: 1 as const,
  revision: 4,
  private_ports: [22, 80],
  public_tcp_ports: [443],
  private_port_ranges: [{ start: 80, end: 90 }],
  public_tcp_port_ranges: [],
  default_rule_exposure: ["private" as const],
};
beforeEach(() => {
  vi.resetAllMocks();
  h.get.mockResolvedValue(row);
  h.lock.mockImplementation((_key, work) => work());
  h.read.mockResolvedValue(rules);
  h.connect.mockResolvedValue({
    workspace: () => ({ network: { getFirewall: h.read } }),
    dispose: h.dispose,
  });
});
it("reads the stored credential and VM under the authorized organization and releases the connection", async () => {
  const result = await serverFirewall.getFirewall(ctx, "server");
  expect(h.get).toHaveBeenCalledWith("server", "org-a");
  expect(h.connect).toHaveBeenCalledWith("org-a", "credential-a", "vm-a");
  expect(result.private.ranges).toEqual([
    { start: 22, end: 22 },
    { start: 80, end: 90 },
  ]);
  expect(result.edge).toEqual(result.private);
  expect(result.publicTcp.ranges).toEqual([{ start: 443, end: 443 }]);
  expect(h.dispose).toHaveBeenCalledOnce();
});
it("keeps split edge rules separate and retains the public allow-all flag", () => {
  const result = presentFirewall({
    ...rules,
    edge_separated: true,
    edge_port_ranges: [],
    public_tcp_allow_all: true,
  });
  expect(result.edge.ranges).toEqual([]);
  expect(result.publicTcp.all).toBe(true);
});
it("a different organization or a denied firewall read never gets rules from another credential", async () => {
  h.get.mockResolvedValueOnce(null);
  await expect(serverFirewall.getFirewall(ctx, "other")).rejects.toThrow();
  expect(h.connect).not.toHaveBeenCalled();
  h.read.mockRejectedValueOnce({ status: 403, code: "permission_denied" });
  await expect(serverFirewall.getFirewall(ctx, "server")).rejects.toMatchObject({
    code: "FIREWALL_CONSENT_REQUIRED",
  });
  expect(h.connect).toHaveBeenCalledTimes(1);
  expect(h.dispose).toHaveBeenCalledOnce();
});
it("allows only Edge setup on a VM, rechecks admin and target under lock, and excludes Cloud Spaces", async () => {
  const work = vi.fn().mockResolvedValue("done");
  await expect(withComponentProvisioning(ctx, "server", ["edge"], work)).resolves.toBe("done");
  expect(h.authorize).toHaveBeenCalledTimes(2);
  expect(h.get).toHaveBeenCalledTimes(2);
  expect(h.lock.mock.calls[0][0]).toBe("provision:server:server");
  await expect(withComponentProvisioning(ctx, "server", ["docker"], work)).rejects.toThrow();
  h.get.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, workspaceId: "cloud" });
  await expect(withComponentProvisioning(ctx, "server", ["edge"], work)).rejects.toThrow();
  expect(work).toHaveBeenCalledTimes(1);
  expect(h.ssh).not.toHaveBeenCalled();
});
