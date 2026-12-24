// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { OverviewTab } from "@/app/(dashboard)/servers/[serverId]/_components/overview-tab";
import ServerResourceInspector from "./ServerResourceInspector";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/system", () => ({ systemApi: { serverUsageConsumers: read } }));

let root: Root;
let host: HTMLElement;
const close = vi.fn();
const snapshot = {
  measuredAt: "2026-12-10T10:30:00Z", partial: false,
  projects: [
    { id: "worker", name: "Worker", deploymentId: "old", environment: "Testing", cpuPercent: 5, memoryMb: 500, diskBytes: null, canStop: false, canDelete: false },
    { id: "api", name: "API", deploymentId: "live", environment: "Production", cpuPercent: 50, memoryMb: 30, diskBytes: null, canStop: true, canDelete: true },
  ],
  processes: [{ name: "node", pid: 32, cpuPercent: 45, memoryMb: 100 }],
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const first = () => dialog().querySelector("li")!.textContent;
const select = async (label: string) => {
  const tab = [...dialog().querySelectorAll("button")].find(el => el.textContent?.trim() === label)!;
  await act(async () => tab.click());
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  read.mockReset().mockResolvedValue(snapshot);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("requests nothing on the overview and makes only the three resource cards interactive", async () => {
  const render = (id?: string) => act(async () => root.render(
    <I18nProvider>
      <OverviewTab stats={null} components={[]} checking={false} showComponents={false}
        monitorConnected monitorError={null} onReconnectMonitor={vi.fn()} inspectServerId={id} />
    </I18nProvider>,
  ));
  await render();
  expect(host.querySelectorAll("button")).toHaveLength(0);
  await render("s1");
  const cards = host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]');
  expect(cards).toHaveLength(3);
  expect(read).not.toHaveBeenCalled();
  await act(async () => cards[1].click());
  expect(read).toHaveBeenCalledExactlyOnceWith("s1", "compute");
  expect(first()).toContain("Worker");
  await act(async () => dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();
});

it("reorders the same compute reading and exposes review links only on authorized projects", async () => {
  await act(async () => root.render(<I18nProvider><ServerResourceInspector serverId="s1" initialMetric="cpu" onClose={close} /></I18nProvider>));
  expect(first()).toContain("API");
  const actions = dialog().querySelectorAll('a[href*="review="]');
  expect([...actions].map(el => el.getAttribute("href"))).toEqual([
    "/projects/api/advanced?review=stop&deployment=live",
    "/projects/api/advanced?review=delete&deployment=live",
  ]);
  expect(dialog().textContent).toContain("node");
  await select("Memory");
  expect(first()).toContain("Worker");
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce({
    ...snapshot, projects: [{ ...snapshot.projects[1], diskBytes: 2048 }], processes: [],
    storage: { volumes: 4096, images: 2048, layers: 0, cache: null },
  });
  await select("Disk");
  expect(read).toHaveBeenLastCalledWith("s1", "disk");
  expect(first()).toContain("2.0 KB");
  expect(dialog().textContent).not.toContain("node");
  const totals = dialog().querySelectorAll("ol")[1];
  expect(totals.querySelector("li")?.textContent).toContain("Volumes");
  expect(totals.querySelectorAll("li")).toHaveLength(3);
  expect(totals.querySelector("a,button")).toBeNull();
});

it("discards a late compute response after choosing disk and allows retry", async () => {
  let finish!: (value: typeof snapshot) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockRejectedValueOnce(new Error("Unavailable"));
  await act(async () => root.render(<I18nProvider><ServerResourceInspector serverId="s1" initialMetric="cpu" onClose={close} /></I18nProvider>));
  await select("Disk");
  await act(async () => finish(snapshot));
  expect(dialog().querySelector('[role="alert"]')).toBeTruthy();
  expect(dialog().textContent).not.toContain("Worker");
  read.mockResolvedValueOnce({ ...snapshot, projects: [], processes: [] });
  await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label="Refresh resource usage"]')!.click());
  expect(read).toHaveBeenCalledTimes(3);
  expect(dialog().textContent).toContain("No measurable");
});
