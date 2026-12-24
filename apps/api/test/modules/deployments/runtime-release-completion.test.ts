import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeployPhaseInputs } from "@repo/platform/engine/modules/deployments/runtime-release/deploy";
import {
  completeServerRelease,
  inspectStaticRelease,
} from "@repo/platform/engine/modules/deployments/runtime-release/complete";

const h = vi.hoisted(() => ({ success: vi.fn(), tls: vi.fn() }));
vi.mock("@repo/platform/engine/lib/routing-domains", () => ({ auditRoutedDomainTls: h.tls }));
vi.mock("@repo/platform/engine/modules/deployments/deployment-lifecycle", async () => ({
  onSuccess: h.success,
  routeIssuesWarning: (await import("@repo/platform/engine/lib/route-warnings")).routeIssuesWarning,
}));

const hostname = "app.test";
const result = { status: "ready" as const, containerId: "release" };
function fixture() {
  const probeStaticRoot = vi.fn();
  const phase = {
    ctx: {},
    dep: { meta: {} },
    project: { id: "project" },
    snapshot: {},
    buildResult: { durationMs: 42 },
    deployRouting: { deployMode: "server" },
    routing: { probeStaticRoot },
    routeState: { publicEndpoints: [{ hostname }] },
    logger: { log: vi.fn() },
  } as unknown as DeployPhaseInputs;
  const checks: Parameters<typeof completeServerRelease>[2] = {
    auditPublishedPorts: vi.fn(async () => []),
    routableDomains: [
      {
        hostname,
        tls: false,
        requiresSslTooling: false,
        provisionSsl: false,
        terminatesTlsLocally: false,
        isCloud: false,
      },
    ],
    domainClaimWarnings: [],
    readinessWarnings: [],
    routedHostnames: [hostname],
    requireVerifiedRoutes: false,
  };
  return { phase, checks, probeStaticRoot };
}

describe("shared server release completion", () => {
  beforeEach(() => {
    h.success.mockReset();
    h.tls.mockReset().mockResolvedValue([]);
  });

  it("records one ordinary release and preserves routed URLs and runtime image receipts", async () => {
    const { phase, checks } = fixture();
    phase.buildResult.imageRef = "app:v1";
    phase.buildResult.baseImages = [];
    await completeServerRelease(phase, result, checks);
    expect(h.success).toHaveBeenCalledTimes(1);
    expect(h.success).toHaveBeenCalledWith(phase.ctx, {
      containerId: "release",
      durationMs: 42,
      routedHostnames: [hostname],
      metaPatch: { runtimeImages: { app: [], artifacts: { app: "app:v1" } } },
    });
  });

  it("keeps readiness and cleanup warnings out of Retry routing", async () => {
    const { phase, checks } = fixture();
    checks.readinessWarnings.push("slow response");
    checks.hostPortClaimWarning = "reservation pending";
    checks.roleRetirementWarning = "cleanup deferred";
    await completeServerRelease(phase, result, checks);
    expect(h.success.mock.calls[0]![1]).toMatchObject({
      warningMessage: "slow response · reservation pending · cleanup deferred",
      routedHostnames: [],
      metaPatch: { readinessWarning: "slow response" },
    });
    expect(h.success.mock.calls[0]![1].metaPatch).not.toHaveProperty("edgeUnsynced");
  });

  it("rechecks published static files and retains edge, TLS and output warnings together", async () => {
    const { phase, checks, probeStaticRoot } = fixture();
    Object.assign(phase.deployRouting, {
      deployMode: "static-file-serve",
      staticServeOutputDir: "dist",
    });
    probeStaticRoot
      .mockResolvedValueOnce({ checked: true, found: true, hasIndex: true })
      .mockResolvedValueOnce({ checked: true, found: false, hasIndex: false });
    expect((await inspectStaticRelease(phase, "/release")).problems).toEqual([]);
    checks.edgeSyncWarning = "sync pending";
    h.tls.mockResolvedValue([hostname]);
    await completeServerRelease(
      phase,
      { ...result, containerId: "/release", routeWarnings: ["route pending"] },
      checks,
    );
    expect(probeStaticRoot).toHaveBeenCalledTimes(2);
    expect(h.success.mock.calls[0]![1]).toMatchObject({
      routedHostnames: [],
      metaPatch: {
        edgeUnsynced: true,
        staticServeOutputDir: "dist",
        deployWarning: expect.stringMatching(
          /sync pending.*route pending.*HTTPS.*Static output.*404/,
        ),
      },
    });
  });

  it("refuses an unverified cutover even if route registration returned no error", async () => {
    const { phase, checks } = fixture();
    checks.requireVerifiedRoutes = true;
    checks.routedHostnames = [];
    await expect(completeServerRelease(phase, result, checks)).rejects.toThrow("verify every");
    checks.routedHostnames = [hostname];
    h.tls.mockResolvedValue([hostname]);
    await expect(completeServerRelease(phase, result, checks)).rejects.toThrow("HTTPS");
    expect(h.success).not.toHaveBeenCalled();
  });

  it("checks cancellation after the audits and before success", async () => {
    const { phase, checks } = fixture();
    const controller = new AbortController();
    phase.cancellationSignal = controller.signal;
    h.tls.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(completeServerRelease(phase, result, checks)).rejects.toThrow(/cancel/i);
    expect(h.success).not.toHaveBeenCalled();
  });
});
