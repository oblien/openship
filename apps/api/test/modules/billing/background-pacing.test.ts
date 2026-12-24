import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pages: new Map<string, unknown>(),
  schedules: new Map<string, { cronExpression: string; onTick: () => Promise<void> }>(),
  listReady: vi.fn(), sync: vi.fn(), getEntitlement: vi.fn(), getSubscription: vi.fn(),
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
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({ getOblienBillingApi: () => ({ getEntitlement: h.getEntitlement, getSubscription: h.getSubscription }) }));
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
import { computeMailCoverage, includedManageCoverage } from "@repo/platform/engine/modules/billing/compute-coverage";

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
    const last = { organizationId: "last" };
    h.listReady.mockResolvedValueOnce([...page, last]).mockResolvedValueOnce([last]).mockResolvedValueOnce([]);
    await Promise.all([management.onTick(), management.onTick()]);
    expect(h.sync).toHaveBeenCalledTimes(10);
    // Replace the runner while retaining only the shared scan position.
    await scheduleBillingAnniversary();
    const other = h.schedules.get("billing:management-subscriptions")!;
    await other.onTick();
    expect(h.listReady).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    await other.onTick();
    expect(h.listReady).toHaveBeenLastCalledWith("9", 11);
    expect(h.sync).toHaveBeenLastCalledWith("last");
    vi.advanceTimersByTime(60_000);
    await management.onTick();
    expect(h.listReady).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(180_000);
    await management.onTick();
    expect(h.listReady).toHaveBeenLastCalledWith(undefined, 11);
  });

  it("restarts a full 50-account pass at minute five without skipping or repeating the lookahead", async () => {
    vi.useFakeTimers();
    await scheduleBillingAnniversary();
    const management = h.schedules.get("billing:management-subscriptions")!;
    const accounts = Array.from({ length: 50 }, (_, i) => ({ organizationId: String(i).padStart(2, "0") }));
    h.listReady.mockImplementation(async (after: string | undefined, take: number) =>
      accounts.filter(row => !after || row.organizationId > after).slice(0, take));
    for (let minute = 0; minute < 5; minute++) {
      await management.onTick();
      vi.advanceTimersByTime(60_000);
    }
    expect(h.sync.mock.calls.map(([id]) => id)).toEqual(accounts.map(row => row.organizationId));
    await management.onTick();
    expect(h.sync).toHaveBeenCalledTimes(60);
    expect(h.sync).toHaveBeenNthCalledWith(51, "00");
  });

  it("shares pending Compute terms between Manage and Mail without caching failures", async () => {
    h.getEntitlement.mockResolvedValue({
      tierId: "capacity", status: "active", computeCovered: true,
      periodEnd: new Date(Date.now() + 86400000).toISOString(),
    });
    h.getSubscription.mockRejectedValue(new Error("throttled"));
    const results = await Promise.allSettled([computeMailCoverage("org"), includedManageCoverage("org")]);
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(h.getSubscription).toHaveBeenCalledTimes(1);
    await expect(includedManageCoverage("org")).rejects.toThrow("throttled");
    expect(h.getSubscription).toHaveBeenCalledTimes(2);
  });

  it("coalesces only concurrent reads within the organization and drops failed and successful reads", async () => {
    h.getEntitlement.mockRejectedValueOnce(new Error("throttled")).mockResolvedValue({ status: "inactive" });
    const results = await Promise.allSettled([includedManageCoverage("a"), includedManageCoverage("a"), includedManageCoverage("b")]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(h.getEntitlement).toHaveBeenCalledTimes(2);
    await expect(includedManageCoverage("a")).resolves.toBeNull();
    await expect(includedManageCoverage("b")).resolves.toBeNull();
    expect(h.getEntitlement).toHaveBeenCalledTimes(4);
  });
});
