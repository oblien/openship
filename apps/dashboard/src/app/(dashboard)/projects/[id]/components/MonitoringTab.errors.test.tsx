// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { clearProjectEndpointCaches } from "@/hooks/useProjectEndpoints";
import { mockGeo, mockSingleUsage } from "@/components/monitoring/fixtures";
import { MonitoringTab } from "./MonitoringTab";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  id: "",
  project: {} as Record<string, unknown>,
  deployMode: "selfhosted",
  usage: null as unknown,
}));
vi.mock("@/lib/api", () => ({
  api: { get: h.get },
  projectsApi: {},
  ApiError: class extends Error {},
  endpoints: {
    analytics: {
      overview: "/analytics/overview",
      geo: "/analytics/geo",
      usageHistory: "/analytics/usage/history",
    },
  },
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({
    id: h.id,
    domain: "app.example.com",
    projectData: { id: h.id, activeDeploymentId: "published", domains: [{ domain: "app.example.com" }], ...h.project },
  }),
}));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ deployMode: h.deployMode }) }));
vi.mock("@/hooks/useProjectUsageStream", () => ({
  useProjectUsageStream: () => ({
    usage: h.usage,
    isConnected: true,
    isConnecting: false,
    error: null,
    reconnect: vi.fn(),
  }),
}));
vi.mock("@/hooks/useRequestLogStream", () => ({
  useRequestLogStream: () => ({ reconnect: vi.fn() }),
}));

type Source = "overview" | "geo" | "history";
const sourceOf = (path: string): Source =>
  path.endsWith("overview") ? "overview" : path.endsWith("geo") ? "geo" : "history";
const responses = {
  overview: {
    data: {
      summary: {
        totalRequests: 640,
        pageRequests: 600,
        uniqueVisitors: 34,
        bandwidthIn: 10,
        bandwidthOut: 20,
        avgResponseTimeMs: 12,
        lastUpdated: null,
      },
      periods: [],
    },
  },
  geo: { data: mockGeo() },
  history: { data: { buckets: [], services: [], granularityMinutes: 5, serviceKey: null } },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let root: Root;
let element: HTMLDivElement;
let serial = 0;
let failures: Partial<Record<Source, Error>>;
async function render() {
  await act(async () =>
    root.render(
      <I18nProvider>
        <MonitoringTab />
      </I18nProvider>,
    ),
  );
}
function retry() {
  return element.querySelector<HTMLButtonElement>('[role="alert"] button')!;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  clearProjectEndpointCaches();
  h.id = `monitoring-errors-${++serial}`;
  h.project = {};
  h.deployMode = "selfhosted";
  h.usage = mockSingleUsage;
  failures = {};
  h.get.mockReset().mockImplementation(async (path: string) => {
    const source = sourceOf(path);
    if (failures[source]) throw failures[source];
    return responses[source];
  });
  element = document.createElement("div");
  document.body.appendChild(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("project monitoring request failures", () => {
  it("shows one retryable failure when opening offline, without reporting empty traffic or history", async () => {
    failures = {
      overview: new TypeError("Failed to fetch"),
      geo: new TypeError("Failed to fetch"),
      history: new TypeError("Failed to fetch"),
    };
    await render();
    expect(element.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(element.textContent).not.toContain("No monitoring data yet");
    expect(element.textContent).not.toContain("No country data for this period yet");
    expect(element.textContent).not.toContain("No usage history yet");
    const pending = deferred<(typeof responses)[Source]>();
    h.get.mockImplementation(() => pending.promise);
    await act(async () => retry().click());
    expect(retry().disabled).toBe(true);
    await act(async () => retry().click());
    expect(h.get).toHaveBeenCalledTimes(6);
    // Failed requests remain retryable when the next attempt also loses the connection.
    await act(async () => pending.reject(new TypeError("Connection lost again")));
    expect(retry().disabled).toBe(false);
    expect(element.textContent).toContain("Connection lost again");
  });

  it.each(["overview", "geo", "history"] as const)(
    "retries a failed %s read without refetching healthy endpoints",
    async (source) => {
      failures[source] = new DOMException("Request timed out", "AbortError");
      await render();
      expect(element.querySelector('[role="alert"]')?.textContent).toContain("Request timed out");
      delete failures[source];
      await act(async () => retry().click());
      expect(
        h.get.mock.calls.map(([path]) => sourceOf(path)).filter((key) => key === source),
      ).toHaveLength(2);
      expect(h.get).toHaveBeenCalledTimes(4);
      expect(element.querySelector('[role="alert"]')).toBeNull();
      expect(element.textContent).toContain("640");
      expect(element.textContent).toContain("United States");
    },
  );

  it("retains last-known geography after a poll and a manual retry both fail", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    await render();
    failures.geo = new TypeError("Connection lost");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(element.textContent).toContain("United States");
    expect(element.querySelector('[role="alert"]')?.textContent).toContain("last available data");
    await act(async () => retry().click());
    expect(element.textContent).toContain("United States");
    expect(element.textContent).not.toContain("No country data for this period yet");
    expect(retry().disabled).toBe(false);
  });

  it("does not request unsupported history on Desktop", async () => {
    h.deployMode = "desktop";
    await render();
    expect(h.get.mock.calls.map(([path]) => sourceOf(path))).toEqual(["overview", "geo"]);
  });

  it("reads CloudFront only once for all aliases, without a host filter, resource history or visitor data", async () => {
    h.project = {
      awsRelease: { kind: "node" }, providerUrl: "https://release.cloudfront.net",
      domains: [{ domain: "app.example.com" }, { domain: "shop.example.com" }],
    };
    await render();
    expect(h.get).toHaveBeenCalledOnce();
    expect(h.get).toHaveBeenCalledWith("/analytics/overview", {
      params: { projectId: h.id }, timeout: 60_000,
    });
    expect(element.textContent).toContain("CloudFront requests");
    expect(element.textContent).toContain("640");
    expect(element.textContent).toContain("20 B");
    expect(element.textContent).toContain("10 B in");
    expect(element.textContent).not.toMatch(/Visitors|Visitor-days|Avg Response|Usage over time/);
    expect(element.querySelector('[aria-label="Scope to a domain"]')).toBeNull();
  });

  it("reports Worker requests without inferring bandwidth or visitors from the invocation count", async () => {
    h.project = { cloudflareRelease: { kind: "node" }, providerUrl: "https://app.project.workers.dev" };
    await render();
    expect(h.get).toHaveBeenCalledOnce();
    expect(element.textContent).toContain("Cloudflare Workers requests");
    expect(element.textContent).not.toMatch(/Visitors|Visitor-days|Avg Response|Usage over time|20 B|10 B in/);
  });

  it.each(["aws", "cloudflare"])("separates %s delivery totals from confirmed proxied host analytics", async target => {
    h.project = {
      [target + "Release"]: { kind: "static" },
      providerUrl: target === "aws" ? "https://release.cloudfront.net" : "https://app.demo.workers.dev",
      access: { kind: "custom", host: "www.example.com" },
    };
    h.get.mockImplementation(async (path: string) => sourceOf(path) === "geo" ? {
      data: { ...mockGeo(), source: "cloudflare", visits: 78, visitorDays: 0, approximate: true }
    } : responses.overview);
    await render();
    expect(h.get).toHaveBeenCalledWith("/analytics/overview", {
      params: { projectId: h.id, ...(target === "cloudflare" && { domain: "www.example.com" }) }, timeout: 60_000,
    });
    expect(h.get).toHaveBeenCalledWith("/analytics/geo", { params: { projectId: h.id, domain: "www.example.com" } });
    expect(element.textContent).toContain(target === "aws" ? "CloudFront requests" : "Cloudflare requests");
    expect(element.textContent).toContain("Cloudflare · www.example.com");
    expect(element.textContent).toContain("78Visits");
    expect(element.textContent).toContain("United States");
    expect(element.textContent).not.toMatch(/Visitor-days|Live hits|Avg Response|Usage over time/);
  });

  it("omits DNS-only host details when the provider returns no Cloudflare analytics", async () => {
    h.project = { awsRelease: { kind: "node" }, access: { kind: "custom", host: "www.example.com" } };
    await render();
    expect(element.textContent).toContain("CloudFront requests");
    expect(element.textContent).not.toMatch(/Cloudflare|Visitors|Visitor-days|United States/);
  });

  it("does not present empty CloudFront counters for a legacy Lambda URL", async () => {
    h.project = { deployTarget: "aws", providerUrl: "https://example.lambda-url.us-east-1.on.aws/" };
    await render();
    expect(h.get).not.toHaveBeenCalled();
    expect(element.textContent).toContain("Traffic metrics are unavailable");
    expect(element.textContent).not.toContain("CloudFront requests");
  });
});
