import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import { providerDependencies } from "@repo/platform/engine/modules/compute/provider.operations";

const h = vi.hoisted(() => ({
  grant: vi.fn(),
  admin: vi.fn(),
  inspect: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  dispose: vi.fn(),
  lock: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/compute/destinations", () => ({ computeOperations: {} }));
vi.mock("@repo/platform/engine/lib/connected-oblien-vm", () => ({
  connectedOblienVmGrant: h.grant,
}));
vi.mock("@repo/platform/engine/lib/organization-authorization", () => ({
  requireOrganizationAdmin: h.admin,
}));
vi.mock("@repo/platform/engine/lib/audit-emitter", () => ({
  audit: { recordAsync: h.audit },
  operationAuditContext: () => ({}),
}));
const ctx = { organizationId: "workspace-a" } as ExecutionContext;
const ref = { credentialId: "credential-a", vmId: "vm-a" };
const connection = {
  inspect: h.inspect,
  runExclusive: h.lock,
  workspace: () => ({ start: h.start, stop: h.stop }),
  dispose: h.dispose,
};
const running = { status: "active", info: { status: "running" } };
beforeEach(() => {
  vi.resetAllMocks();
  h.grant.mockResolvedValue({ connection, canPower: true });
  h.inspect.mockResolvedValue(running);
  h.lock.mockImplementation((work) => work());
  h.stop.mockResolvedValue({ success: true });
});
it("observes the selected VM and dispatches an owner-authorized stop under its lock", async () => {
  await expect(providerDependencies.getConnectedVmPower(ctx, ref)).resolves.toEqual({
    state: "running",
    actions: ["stop"],
  });
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.grant).toHaveBeenCalledWith(ctx.organizationId, ref.credentialId, ref.vmId);
  h.inspect
    .mockResolvedValueOnce(running)
    .mockResolvedValue({ status: "active", info: { is_running: false } });
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" }),
  ).resolves.toEqual({ state: "stopped", actions: ["start"] });
  await providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" });
  expect(h.stop).toHaveBeenCalledTimes(1);
  expect(h.audit).toHaveBeenCalledTimes(1);
  expect(h.lock).toHaveBeenCalledTimes(2);
  expect(h.dispose).toHaveBeenCalledTimes(3);
});
it("rejects missing consent, transitional, rejected and lost provider responses", async () => {
  h.grant.mockResolvedValue({ connection, canPower: false });
  await expect(providerDependencies.getConnectedVmPower(ctx, ref)).resolves.toEqual({
    state: "running",
    actions: [],
  });
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" }),
  ).rejects.toMatchObject({ code: "OBLIEN_POWER_CONSENT" });
  h.grant.mockResolvedValue({ connection, canPower: true });
  h.inspect.mockResolvedValueOnce({ status: "active", info: { status: "starting" } });
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(h.stop).not.toHaveBeenCalled();
  h.stop.mockResolvedValueOnce({ success: false });
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" }),
  ).rejects.toMatchObject({ code: "OBLIEN_POWER_REJECTED" });
  h.stop.mockRejectedValueOnce(new Error("private transport details"));
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "stop" }),
  ).rejects.toMatchObject({ code: "OBLIEN_POWER_UNCONFIRMED" });
  expect(h.audit).not.toHaveBeenCalled();
});
it("checks workspace administration before resolving a grant and again inside the mutation lock", async () => {
  h.admin.mockRejectedValueOnce(new Error("forbidden"));
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "start" }),
  ).rejects.toThrow("forbidden");
  expect(h.grant).not.toHaveBeenCalled();
  h.admin.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("revoked"));
  await expect(
    providerDependencies.setConnectedVmPower(ctx, { ...ref, power: "start" }),
  ).rejects.toThrow();
  expect(h.start).not.toHaveBeenCalled();
  expect(h.dispose).toHaveBeenCalledOnce();
});
