import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pages: new Map<string, unknown>(),
  schedules: new Map<string, { cronExpression: string; onTick: () => Promise<void> }>(),
  listReady: vi.fn(), sync: vi.fn(), getEntitlement: vi.fn(),
}));
vi.mock("@repo/platform/engine/config/env", () => ({ env: { CLOUD_MODE: true } }));
vi.mock("@repo/platform/engine/lib/cache-store/index", () => ({ cacheStore: async () => h.pages }));
vi.mock("@repo/platform/engine/lib/provision-lock", async () => {
  const { tryWithKeyedMutex } = await import("@repo/core");
  return { tryWithProvisionLock: tryWithKeyedMutex };
});
vi.mock("@repo/platform/engine/lib/job-runner/index", () => ({
  getJobRunner: async () => ({ scheduleRecurring: (job: { jobId: string; cronExpression: string; onTick: () => Promise<void> }) =>
    h.schedules.set(job.jobId, job) }),
}));
vi.mock("@repo/platform/engine/modules/billing/billing-oblien-quota", () => ({}));
vi.mock("@repo/platform/engine/modules/billing/management.service", () => ({ syncManagementBilling: h.sync }));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({ getOblienBillingApi: () => ({ getEntitlement: h.getEntitlement }) }));
vi.mock("@repo/platform/engine/modules/managed-mail/dedicated-contract", () => ({ isDedicatedMailNamespace: () => false }));
vi.mock("@repo/platform/engine/modules/billing/billing-catalog", () => ({}));
vi.mock("@repo/db", () => ({
  repos: {
    managementBilling: { listReady: h.listReady },
    organization: { findById: async () => ({ oblienNamespace: "same-name" }) },
    cloudWorkspace: { listByOrganization: async () => [] },
  },
}));

import { scheduleBillingAnniversary } from "@repo/platform/engine/modules/billing/billing-anniversary.cron";
import { paidComputeCoverage } from "@repo/platform/engine/modules/billing/compute-coverage";

afterEach(() => {
  vi.useRealTimers();
  h.pages.clear();
  vi.clearAllMocks();
});

describe("background Cloud billing", () => {
  it("staggers pages, skips overlapping ticks and keeps the original minimum pass interval", async () => {
    vi.useFakeTimers();
    await scheduleBillingAnniversary();
    const management = h.schedules.get("billing:management-subscriptions")!;
    expect(h.schedules.get("billing:anniversary-reset")?.cronExpression).toBe("15 * * * * *");
    expect(management.cronExpression).toBe("45 * * * * *");
    const page = Array.from({ length: 10 }, (_, i) => ({ organizationId: String(i) }));
    h.listReady.mockResolvedValueOnce(page).mockResolvedValueOnce([{ organizationId: "last" }]).mockResolvedValueOnce([]);
    await Promise.all([management.onTick(), management.onTick()]);
    expect(h.sync).toHaveBeenCalledTimes(10);
    // Replace the runner while retaining only the shared scan position.
    await scheduleBillingAnniversary();
    const other = h.schedules.get("billing:management-subscriptions")!;
    await other.onTick();
    expect(h.listReady).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    await other.onTick();
    expect(h.listReady).toHaveBeenLastCalledWith("9", 10);
    expect(h.sync).toHaveBeenLastCalledWith("last");
    vi.advanceTimersByTime(60_000);
    await management.onTick();
    expect(h.listReady).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(180_000);
    await management.onTick();
    expect(h.listReady).toHaveBeenLastCalledWith(undefined, 10);
  });

  it("coalesces only concurrent reads within the organization and drops failed and successful reads", async () => {
    h.getEntitlement.mockRejectedValueOnce(new Error("throttled")).mockResolvedValue({ status: "inactive" });
    const results = await Promise.allSettled([paidComputeCoverage("a"), paidComputeCoverage("a"), paidComputeCoverage("b")]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(h.getEntitlement).toHaveBeenCalledTimes(2);
    await expect(paidComputeCoverage("a")).resolves.toBeNull();
    await expect(paidComputeCoverage("b")).resolves.toBeNull();
    expect(h.getEntitlement).toHaveBeenCalledTimes(4);
  });
});
