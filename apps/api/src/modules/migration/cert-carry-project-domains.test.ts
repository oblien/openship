import { afterEach, describe, expect, it, vi } from "vitest";
import { repos, type Domain } from "@repo/db";
import { migrationCertificateHostnames } from "@repo/platform/engine/modules/migration/migration-routes";

const scan = [{
  existingRoute: [
    { port: 443, path: "/", ssl: { enabled: true }, domains: ["API.example.com.", "scan.example.com", "../bad"] },
    { port: 80, path: "/", ssl: { enabled: false }, domains: ["plain.example.com"] },
  ],
}];

afterEach(() => vi.restoreAllMocks());

describe("certificate transfer during migration", () => {
  it("keeps project aliases with stale SSL status and excludes operator origins rediscovered by a scan", async () => {
    const rows = vi.spyOn(repos.domain, "listByProject").mockResolvedValue([
      { hostname: "api.example.com", operatorManagedOrigin: true, sslStatus: "active" },
      { hostname: "private.example.com", operatorManagedOrigin: true, sslStatus: "active" },
      { hostname: "Site.example.com", operatorManagedOrigin: false, sslStatus: "expired" },
    ] as Domain[]);
    expect(await migrationCertificateHostnames(scan, "project")).toEqual(new Set(["site.example.com", "scan.example.com"]));
    expect(rows).toHaveBeenCalledExactlyOnceWith("project");
  });

  it("uses only TLS-enabled scan results when adopting a stack without a project", async () => {
    const rows = vi.spyOn(repos.domain, "listByProject");
    expect(await migrationCertificateHostnames(scan)).toEqual(new Set(["api.example.com", "scan.example.com"]));
    expect(rows).not.toHaveBeenCalled();
  });

  it("does not fall back to the scan when domain ownership cannot be checked", async () => {
    vi.spyOn(repos.domain, "listByProject").mockRejectedValue(new Error("ownership unavailable"));
    await expect(migrationCertificateHostnames(scan, "project")).rejects.toThrow("ownership unavailable");
  });
});
