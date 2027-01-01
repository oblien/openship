// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { systemApi } from "@/lib/api/system";
import { ServerUsageHistory } from "./ServerUsageHistory";

it("keeps project CPU and memory values readable against the tooltip surface", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 480, 170),
  );
  vi.spyOn(systemApi, "serverUsageHistory").mockResolvedValue({
    granularityMinutes: 10,
    projects: [{ id: "api", name: "API" }],
    buckets: [
      {
        minute: 100,
        hasData: true,
        cpuPercent: 25,
        load1: 1,
        memoryUsedMb: 768,
        memoryTotalMb: 1024,
        diskUsedMb: 50,
        diskTotalMb: 100,
        counterSeconds: 600,
        networkRxBytes: 0,
        networkTxBytes: 0,
        diskReadBytes: 0,
        diskWriteBytes: 0,
        projects: [{ id: "api", cpuPercent: 20, memoryMb: 512 }],
        otherCpuPercent: 5,
        otherMemoryMb: 256,
        processMinute: 100,
        processes: [],
      },
    ],
  });
  const host = document.createElement("div");
  host.style.setProperty("--th-card-bg-solid", "white");
  host.style.setProperty("--color-popover", "white");
  host.style.setProperty("--color-foreground", "black");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ServerUsageHistory serverId="server" />));
    const charts = host.querySelectorAll<HTMLElement>('[role="application"]');
    for (const [index, value] of ["20%", "512 MB"].entries()) {
      await act(async () => charts[index]!.focus());
      const tooltip = charts[index]!.parentElement!.querySelector(".recharts-default-tooltip")!;
      expect(tooltip.textContent).toContain(value);
      const rows = tooltip.querySelectorAll<HTMLElement>("li");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(getComputedStyle(row).color).toBe("black");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
