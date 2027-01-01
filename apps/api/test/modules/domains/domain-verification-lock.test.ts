import { describe, expect, it, vi } from "vitest";
import { DOMAIN_VERIFY_CONCURRENCY } from "@repo/core";
import { withDomainVerification } from "@repo/platform/engine/modules/domains/domain-verification-lock";

vi.mock("@repo/db", () => ({
  withAdvisoryLock: async <T>(_key: string, run: () => Promise<T>) => run(),
}));

describe("domain verification admission", () => {
  it("allows parallel domains, caps each user and excludes duplicate checks from any source", async () => {
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const check = vi.fn(() => hold);
    const running = Array.from({ length: DOMAIN_VERIFY_CONCURRENCY }, (_, n) =>
      withDomainVerification("user-a", "domain-" + n, check));
    const extra = vi.fn(async () => "done");
    try {
      await expect(withDomainVerification("user-a", "extra", extra)).rejects.toMatchObject({ statusCode: 429 });
      expect(check).toHaveBeenCalledTimes(DOMAIN_VERIFY_CONCURRENCY);
      for (const actor of ["user-a", "user-b", ""])
        await expect(withDomainVerification(actor, "domain-0", extra)).rejects.toMatchObject({ statusCode: 409 });
      expect(extra).not.toHaveBeenCalled();
      await expect(withDomainVerification("user-b", "extra", extra)).resolves.toBe("done");
    } finally {
      finish();
      await Promise.all(running);
    }
    await expect(withDomainVerification("user-a", "domain-0", extra)).resolves.toBe("done");
  });

  it("releases the domain and user slot after a thrown check", async () => {
    await expect(withDomainVerification("user", "failed", async () => {
      throw new Error("offline");
    })).rejects.toThrow("offline");
    await expect(withDomainVerification("user", "failed", async () => false)).resolves.toBe(false);
  });
});
