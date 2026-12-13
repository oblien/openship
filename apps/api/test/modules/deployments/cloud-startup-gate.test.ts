import { describe, expect, it, vi } from "vitest";
import { SYSTEM } from "@repo/core";
import {
  resolveReadinessGate,
  runReadinessGate,
} from "@repo/platform/engine/modules/deployments/readiness-gate";

const docker = { runtime: { supports: (cap: string) => cap === "stabilityProbe" }, cloudHosted: false };
const bare = { runtime: { supports: () => false }, cloudHosted: false };
const cloud = { ...bare, cloudHosted: true };

const effects = () => ({
  stabilize: vi.fn(async () => null as string | null),
  probe: vi.fn(async () => null as string | null),
  onWarn: vi.fn(),
  log: vi.fn(),
});

describe("required startup verification (Cloud and self-hosted)", () => {
  it.each([undefined, null, {}, { enabled: false, stabilization: false }])(
    "watches startup without requiring custom readiness: %j",
    async (config) => {
      const fx = effects();
      await runReadinessGate({ gate: resolveReadinessGate(config, cloud), ...fx });
      expect(fx.stabilize).toHaveBeenCalledWith(SYSTEM.DEPLOYMENTS.STABILIZE_WINDOW_MS);
      expect(fx.probe).not.toHaveBeenCalled();
    },
  );

  it("rejects a crashing container even when the HTTP check only warns", async () => {
    const fx = effects();
    fx.stabilize.mockResolvedValue('"web" exited with code 127: next: not found');
    await expect(
      runReadinessGate({
        gate: resolveReadinessGate({ enabled: true, onFailure: "warn" }, cloud),
        ...fx,
      }),
    ).rejects.toThrow("next: not found");
    expect(fx.probe).not.toHaveBeenCalled();
    expect(fx.onWarn).not.toHaveBeenCalled();
  });

  it("preserves custom HTTP warning policy after startup passes", async () => {
    const fx = effects();
    fx.probe.mockResolvedValue("HTTP readiness timed out");
    await runReadinessGate({
      gate: resolveReadinessGate({ enabled: true, onFailure: "warn" }, cloud),
      ...fx,
    });
    expect(fx.stabilize).toHaveBeenCalledOnce();
    expect(fx.onWarn).toHaveBeenCalledWith("HTTP readiness timed out");
  });

  it("still honors a custom HTTP veto", async () => {
    const fx = effects();
    fx.probe.mockResolvedValue("HTTP readiness timed out");
    await expect(
      runReadinessGate({
        gate: resolveReadinessGate({ enabled: true, onFailure: "fail" }, cloud),
        ...fx,
      }),
    ).rejects.toThrow("HTTP readiness timed out");
  });

  it("uses at least the Cloud startup window, while allowing a longer watch", () => {
    expect(
      resolveReadinessGate({ stabilizationSeconds: 1 }, cloud).stabilization
        .windowMs,
    ).toBe(SYSTEM.DEPLOYMENTS.STABILIZE_WINDOW_MS);
    expect(
      resolveReadinessGate({ stabilizationSeconds: 30 }, cloud).stabilization
        .windowMs,
    ).toBe(30_000);
  });

  it("keeps the service startup verdict separate from its inherited probe policy", () => {
    const gate = resolveReadinessGate({ enabled: true, onFailure: "warn" }, cloud);
    expect(gate.stabilization.onFailure).toBe("fail");
    expect(gate.onFailure).toBe("warn");
  });

  it("leaves non-container callers opt-in", async () => {
    const fx = effects();
    await runReadinessGate({ gate: resolveReadinessGate(null, bare), ...fx });
    expect(fx.stabilize).not.toHaveBeenCalled();
    expect(fx.probe).not.toHaveBeenCalled();
  });

  it("never schedules a container watch for a static release", () => {
    const gate = resolveReadinessGate({ stabilization: true }, { ...docker, staticFiles: true });
    expect(gate.stabilization.enabled).toBe(false);
  });

  it("vetoes a restart loop with no readiness config when verification is required", async () => {
    const fx = effects();
    fx.stabilize.mockResolvedValue('"app" restarted 3 times in the first 15s (exit code 1)');
    await expect(
      runReadinessGate({
        gate: resolveReadinessGate(undefined, docker),
        ...fx,
      }),
    ).rejects.toThrow("restarted 3 times");
  });
});
