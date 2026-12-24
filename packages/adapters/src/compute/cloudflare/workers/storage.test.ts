import { afterEach, describe, expect, it, vi } from "vitest";
import { managedDestination, sameManagedDestination } from "@repo/core";
import { workerStorage } from "./storage";

const storage = workerStorage("a".repeat(32), "credential");
const ok = (result: unknown, cursor?: string) =>
  Response.json({ success: true, result, result_info: { cursor } });
const choice = { binding: "CACHE", kind: "KV" as const, target: "a".repeat(32) };
afterEach(() => vi.unstubAllGlobals());

describe("approved Worker storage", () => {
  it("does not provision a replacement when a resource is missing or permissions are revoked", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(
        Response.json({ success: false, errors: [{ message: "denied" }] }, { status: 403 }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(storage.verify([choice])).rejects.toThrow(/unavailable/);
    await expect(storage.verify([choice])).rejects.toThrow(/denied/);
    expect(fetch.mock.calls.every(([, init]) => !init.method || init.method === "GET")).toBe(true);
  });

  it("uses the R2 cursor and excludes OpenShip backup buckets, including on direct submission", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok({ buckets: [{ name: "openship-backup-secret" }] }, "next/+="))
      .mockResolvedValueOnce(
        ok({ buckets: [{ name: "public-files", creation_date: "2025-10-01T00:00:00Z" }] }),
      );
    vi.stubGlobal("fetch", fetch);
    expect(await storage.manage({ action: "list", kind: "R2" })).toEqual([
      { name: "public-files", id: "public-files", createdAt: "2025-10-01T00:00:00Z" },
    ]);
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get("cursor")).toBe("next/+=");
    await expect(
      storage.verify([{ binding: "FILES", kind: "R2", target: "openship-backup-secret" }]),
    ).rejects.toThrow();
    await expect(storage.verify([choice, choice])).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("pins R2 approval to a particular bucket, including on create", async () => {
    const name = "public-files";
    const createdAt = "2025-10-01T00:00:00Z";
    const bucket = { name, creation_date: createdAt };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(ok({ buckets: [] }))
        .mockResolvedValueOnce(ok(bucket))
        .mockResolvedValueOnce(ok({ buckets: [bucket] }))
        .mockResolvedValueOnce(ok({ buckets: [{ name, creation_date: "2026-10-01T00:00:00Z" }] })),
    );
    expect(await storage.manage({ action: "create", kind: "R2", name })).toEqual([
      { name, id: name, createdAt },
    ]);
    const binding = { binding: "FILES", kind: "R2" as const, target: name };
    await expect(storage.verify([binding])).rejects.toThrow(/creation date/);
    await storage.verify([{ ...binding, createdAt }]);
    await expect(storage.verify([{ ...binding, createdAt }])).rejects.toThrow(/replaced/);
  });

  it("never retries an uncertain create or silently adopts a name collision", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok([]))
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValueOnce(ok([{ id: choice.target, title: "cache" }]));
    vi.stubGlobal("fetch", fetch);
    const create = () => storage.manage({ action: "create", kind: "KV", name: "cache" });
    await expect(create()).rejects.toThrow(/could not be reached/);
    await expect(create()).rejects.toThrow(/already exists/);
    expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });

  it("pins both the approved account resource and its source declaration across deployments", () => {
    const dest = (target: string, sourceId?: string) =>
      managedDestination({
        cloudflareRelease: {
          credentialId: "cf",
          kind: "node",
          storage: [{ ...choice, target, sourceId }],
        },
      })!;
    expect(sameManagedDestination(dest("a"), dest("a"))).toBe(true);
    expect(sameManagedDestination(dest("a"), dest("b"))).toBe(false);
    expect(sameManagedDestination(dest("a"), dest("a", "changed"))).toBe(false);
  });
});
