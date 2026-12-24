// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { OverviewTab } from "@/app/(dashboard)/servers/[serverId]/_components/overview-tab";
import { serverTabHref } from "@/app/(dashboard)/servers/[serverId]/_components/server-tabs";
import ServerResourceInspector, { type ServerMetric } from "./ServerResourceInspector";

const monitor = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useMonitorStream", () => ({ useMonitorStream: monitor }));
let root: Root;
let host: HTMLElement;
const snapshot = {
  measuredAt: "2026-12-10T10:30:00Z", partial: false,
  host: {
    cpuPercent: 68, cpuCores: 2, cpuByCore: [{ id: 0, percent: 41 }, { id: 3, percent: 95 }],
    memoryUsedMb: 1024, memoryTotalMb: 2048, diskUsedMb: 3000, diskTotalMb: 5000,
  },
  projects: [
    { id: "worker", name: "Worker", deploymentId: "old", environment: "Testing", cpuPercent: 5, memoryMb: 500, diskBytes: null, canStop: false, canDelete: false },
    { id: "api", name: "API", deploymentId: "live", environment: "Production", cpuPercent: 50, memoryMb: 30, diskBytes: null, canStop: true, canDelete: true,
      containers: [{ service: "web", cpuPercent: 50, memoryMb: 30 }] },
  ],
  processes: [{ name: "node", pid: 32, cpuPercent: 45, memoryMb: 100, threads: 8, cpuSeconds: 46 }],
};
const disk = {
  ...snapshot, host: { ...snapshot.host, cpuByCore: undefined }, projects: [{ ...snapshot.projects[1], containers: undefined, diskBytes: 2048, storage: { layers: 512, volumes: 1536 } }],
  processes: [], storage: { volumes: 4096, images: 2048, layers: 0, cache: null },
};

function Activity() {
  const [metric, select] = useState<ServerMetric>("cpu");
  return <I18nProvider><ServerResourceInspector serverId="s1" metric={metric} onMetricChange={select} /></I18nProvider>;
}

const select = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find(el =>
    el.getAttribute("aria-label") === label || el.textContent?.startsWith(label));
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
};
const first = () => host.querySelector("li")!.textContent;
const render = () => act(async () => root.render(<Activity />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  monitor.mockReset().mockImplementation((_id, enabled, resource) => ({
    consumers: resource === "disk" ? disk : snapshot, isConnected: enabled, paused: false, error: null,
  }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("links the three eligible cards to Activity, keeping other URL options without opening a stream", async () => {
  const show = (enabled: boolean) => act(async () => root.render(
    <I18nProvider>
      <OverviewTab stats={null} components={[]} checking={false} showComponents={false}
        monitorConnected monitorError={null} onReconnectMonitor={vi.fn()}
        activityHref={enabled ? metric => serverTabHref("/servers/s1", "source=list", "activity", metric) : undefined} />
    </I18nProvider>,
  ));
  await show(false);
  expect(host.querySelector("a")).toBeNull();
  await show(true);
  expect([...host.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(
    ["cpu", "memory", "disk"].map(metric => "/servers/s1?source=list&tab=activity&metric=" + metric),
  );
  expect(serverTabHref("/servers/s1", "tab=activity&metric=disk", "overview")).toBe("/servers/s1?tab=overview");
  expect(monitor).not.toHaveBeenCalled();
});

it("sorts in place and only exposes project review links inside authorized expanded rows", async () => {
  await render();
  expect(first()).toContain("API");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector("a")).toBeNull();
  await select("API");
  expect(first()).toContain("web");
  expect([...host.querySelectorAll('a[href*="review="]')].map(el => el.getAttribute("href"))).toEqual([
    "/projects/api/advanced?review=stop&deployment=live",
    "/projects/api/advanced?review=delete&deployment=live",
  ]);
  await select("Memory");
  expect(first()).toContain("Worker");
  expect(host.textContent).toContain("web");
  expect(monitor).toHaveBeenLastCalledWith("s1", true, "compute");
  await select("Worker");
  expect(host.querySelector('a[href*="review="]')).toBeNull();
  await select("node");
  expect(host.textContent).toContain("Threads");
  expect(host.textContent).toContain("46 s");
  await select("Host processes");
  expect(host.textContent).not.toContain("node");
  await select("Pause");
  expect(monitor).toHaveBeenLastCalledWith("s1", false, "compute");
  expect(first()).toContain("Worker");
  await select("Resume");
  await select("Disk");
  expect(monitor).toHaveBeenLastCalledWith("s1", true, "disk");
  expect(first()).toContain("2.0 KB");
  await select("API");
  expect(first()).toContain("1.5 KB");
  const totals = host.querySelectorAll("ol")[1];
  expect(totals.querySelectorAll("li")).toHaveLength(3);
  await select("Volumes");
  expect(totals.textContent).toContain("shared volumes");
  expect(totals.querySelector("a")).toBeNull();
});

it("keeps CPU and Memory results in place, including idle processes and the expanded CPU breakdown", async () => {
  const sample = {
    ...snapshot, processes: [...snapshot.processes, { name: "idle", pid: 123, cpuPercent: 0, memoryMb: 160 }],
  };
  monitor.mockImplementation((_id, _enabled, resource) => ({
    consumers: resource === "disk" ? disk : sample, isConnected: true, paused: false, error: null,
  }));
  await render();
  const charts = host.querySelectorAll("ol");
  expect(host.textContent).toContain("2 vCPU");
  expect(charts[1].textContent).toContain("idle");
  expect(host.textContent).not.toContain("CPU 3");
  await select("CPU cores");
  const cores = host.querySelector('dl[aria-label="CPU cores"]')!;
  expect(cores.textContent).toContain("CPU 3");
  expect(cores.textContent).toContain("95%");
  await select("Memory");
  expect(host.querySelectorAll("ol")[1]).toBe(charts[1]);
  expect(charts[1].querySelector("li")?.textContent).toContain("idle");
  expect(host.querySelector('dl[aria-label="CPU cores"]')).toBe(cores);
  await select("Disk");
  expect(host.textContent).not.toContain("CPU cores");
  expect(host.textContent).toContain("2 vCPU");
});

it("keeps the expanded row when the other metric ranks it below the first ten", async () => {
  const busy = {
    ...snapshot,
    processes: [
      ...snapshot.processes,
      ...Array.from({ length: 10 }, (_, i) => ({ name: "worker", pid: 100 + i, cpuPercent: 2, memoryMb: 200 + i })),
    ],
  };
  monitor.mockReturnValue({ consumers: busy, isConnected: true, paused: false, error: null });
  await render();
  await select("node");
  const list = host.querySelectorAll("ol")[1];
  const expanded = list.querySelector('[aria-expanded="true"]')!;
  expect(expanded.textContent).toContain("node");
  await select("Memory");
  expect(list.children).toHaveLength(10);
  expect(list.querySelector('[aria-expanded="true"]')).toBe(expanded);
  await select("node");
  expect(list.textContent).not.toContain("node");
  expect(list.children).toHaveLength(10);
});

it("keeps one paused reading across compute metrics and starts Disk on selection", async () => {
  await render();
  await select("Pause");
  await select("Memory");
  expect(monitor).toHaveBeenLastCalledWith("s1", false, "compute");
  monitor.mockClear();
  await select("Disk");
  expect(monitor).not.toHaveBeenCalledWith("s1", true, "compute");
  expect(monitor).toHaveBeenLastCalledWith("s1", true, "disk");
});

it("filters locally by PID and keeps disconnected results read-only", async () => {
  const reconnect = vi.fn();
  monitor.mockReturnValue({ consumers: snapshot, isConnected: false, paused: false, error: "Connection lost", reconnect });
  await render();
  await select("API");
  expect(host.querySelector('a[href*="review="]')).toBeNull();
  await select("Retry");
  expect(reconnect).toHaveBeenCalledOnce();
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "32");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.textContent).not.toContain("Worker");
  expect(host.textContent).toContain("node");
});
