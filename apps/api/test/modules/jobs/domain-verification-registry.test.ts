import "../mail/_setup-env";
import { describe, expect, it, vi } from "vitest";

const recover = vi.hoisted(() => vi.fn().mockResolvedValue({ checked: 0 }));
vi.mock("@repo/platform/engine/modules/projects/hosting-domain-verification", () => ({
  recoverHostingDomainVerifications: recover,
}));

const verifyPendingDomains = vi.hoisted(() => vi.fn());

vi.mock("@repo/platform/engine/modules/domains/domain.service", () => ({
  verifyPendingDomains,
}));

import * as platformConfig from "@repo/platform/engine/lib/platform-config";
import { SYSTEM_JOB_BY_KEY } from "@repo/platform/engine/modules/jobs/job.registry";

describe("domains:verify-pending system job", () => {
  it("is available on Desktop and every other platform", () => {
    const job = SYSTEM_JOB_BY_KEY.get("domains:verify-pending");

    expect(job).toBeDefined();
    expect(job?.available).toBeUndefined();
    expect(job?.defaultCron).toBe("*/13 * * * *");
  });

  it("reports verification and SSL retry outcomes", async () => {
    verifyPendingDomains.mockResolvedValueOnce({
      verified: 2,
      failed: 1,
      stillPending: 3,
      total: 6,
      sslIssued: 4,
      sslRetrying: 1,
      details: [],
    });

    const result = await SYSTEM_JOB_BY_KEY.get("domains:verify-pending")!.run();

    expect(verifyPendingDomains).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledOnce();
    expect(SYSTEM_JOB_BY_KEY.has("domains:verify-hosting")).toBe(false);
    expect(result).toEqual({
      verified: 2,
      failed: 1,
      pending: 3,
      total: 6,
      sslIssued: 4,
      sslRetrying: 1,
    });
  });
});


it("schedules shared SSL renewal for customer hosts on every control plane", () => {
  const spy = vi.spyOn(platformConfig, "platform");
  const job = SYSTEM_JOB_BY_KEY.get("ssl:renew")!;
  try {
    for (const target of ["desktop", "selfhosted", "cloud"] as const) {
      spy.mockReturnValue({ target } as never);
      expect(job.available?.()).toBe(true);
    }
  } finally {
    spy.mockRestore();
  }
});
