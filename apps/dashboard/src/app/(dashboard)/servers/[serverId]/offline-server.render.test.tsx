// @vitest-environment happy-dom
/**
 * The server detail page must survive an UNREACHABLE server.
 *
 * Reported symptom: the (dashboard) error boundary ("This page hit an error") on
 * every visit to an offline server's id page — which is also the only screen
 * carrying "Remove server", so a box that had gone down could not be deleted from
 * the UI at all.
 *
 * This mounts the REAL page inside the REAL (dashboard) provider stack with a real
 * DOM, and stubs only the network. Every component the page mounts for the offline
 * state runs its own code: the connection banner, the overview tab with no stats,
 * the connection card, and the always-mounted migrations tab (which mounts the
 * whole migration wizard whenever the server has no runs). A throw in any of them
 * fails here instead of reaching an operator.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/components/i18n-provider";
import { ToastProvider } from "@/components/toast";
import { ModalProvider } from "@/context/ModalContext";
// The REAL (dashboard) provider stack, so the tree under test sees exactly the
// contexts it sees in the app — a provider missing only here would show up as a
// crash that no user can hit.
import { DashboardProviders } from "../../providers";
import ServerDetailPage from "./page";
import { baseDictionary } from "@/i18n";

// React 19 requires this flag before act() will drive updates.
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let searchParams = new URLSearchParams();
const router = { push: () => {}, replace: vi.fn(), back: () => {}, refresh: () => {} };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/servers/srv_1",
  useSearchParams: () => searchParams,
}));

// Better Auth captures fetch before each test installs its local API fixture.
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
  authClient: { organization: { getActiveMemberRole: async () => ({ data: null, error: null }) } },
  signOut: vi.fn(),
}));

// Streams are not what's under test and happy-dom has no streaming body. The
// page's own null/empty handling stays real.
vi.mock("@/hooks/useMonitorStream", () => ({
  useMonitorStream: () => ({
    stats: null,
    consumers: null,
    usage: null,
    history: [],
    paused: false,
    isConnected: false,
    error: null,
    reconnect: () => {},
    disconnect: () => {},
  }),
}));
vi.mock("@/hooks/useSetupStream", () => ({
  useSetupStream: () => ({
    startInstall: async () => {},
    attachToSession: async () => {},
    disconnect: () => {},
    isConnected: false,
    isConnecting: false,
    components: [],
    logs: [],
    pendingPrompt: null,
    respondToPrompt: async () => {},
    isDone: false,
    finalStatus: null,
    error: null,
  }),
}));

/** The row as the API returns it: present in the DB, unreachable over SSH. */
const OFFLINE_SERVER = {
  id: "srv_1",
  name: "prod-1",
  sshHost: "203.0.113.10",
  sshPort: 22,
  sshUser: "root",
  sshAuthMethod: "key",
  country: null,
  isLocal: false,
};

/**
 * The failure shapes POST system/check really answers with for a box that is not
 * answering — see server-check.controller.ts. Each is a different banner path, and
 * the host-channel ones are what a containerized self-hosted install actually hits.
 */
const CHECK_FAILURES: Array<{ name: string; status: number; body: unknown }> = [
  {
    name: "unreachable (ETIMEDOUT)",
    status: 502,
    body: { error: "connection_failed", message: "connect ETIMEDOUT 203.0.113.10:22" },
  },
  {
    name: "auth rejected",
    status: 400,
    body: { error: "auth_failed", message: "All configured authentication methods failed" },
  },
  {
    name: "no server row / misconfigured",
    status: 400,
    body: { error: "no_server", message: "Server is not configured" },
  },
  {
    name: "host channel blocked (containerized)",
    status: 502,
    body: {
      error: "host_channel_blocked",
      code: "host_channel_blocked",
      message: "connect ETIMEDOUT 172.18.0.1:22",
      target: "172.18.0.1:22",
      hint: "The host firewall is dropping traffic from the bridge network.",
      rule: "sudo ufw allow from 172.18.0.0/16 to any port 22 proto tcp",
      channel: "blocked",
    },
  },
  {
    name: "host channel never provisioned",
    status: 502,
    body: {
      error: "host_channel_blocked",
      code: "host_channel_blocked",
      message: "No host SSH endpoint is configured",
      target: null,
      intendedTarget: "172.18.0.1:22",
      hint: null,
      rule: null,
      channel: "not_configured",
    },
  },
  // Defensive: a proxy/gateway between the dashboard and the API can answer with
  // something that is not the API's JSON at all. The page must still render.
  { name: "opaque gateway error", status: 502, body: "<html>502 Bad Gateway</html>" },
];

function stubFetch(checkFailure: { status: number; body: unknown }, server: Record<string, unknown> = OFFLINE_SERVER) {
  let hasServerKey = true;
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(
      typeof input === "string" ? input : (input as Request)?.url ?? input,
    );
    const json = (body: unknown, status = 200) =>
      typeof body === "string"
        ? new Response(body, { status, headers: { "content-type": "text/html" } })
        : new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });

    if (url.endsWith("/terminal/ticket")) return json({ message: "Server offline" }, 503);
    if (url.includes("system/check")) return json(checkFailure.body, checkFailure.status);
    if (/system\/servers\/srv_1(\?|$)/.test(url)) return json(server);
    if (url.endsWith("/system/servers/srv_1/github")) {
      if (init?.method === "DELETE") {
        hasServerKey = false;
        return json({ ok: true });
      }
      return json({ mode: hasServerKey ? "ssh-server-key" : null, connected: hasServerKey, deployKeyCount: 0 });
    }
    if (url.includes("system/servers/srv_1/usage/history"))
      return json({ granularityMinutes: 5, buckets: [], projects: [] });
    if (url.includes("system/servers/destinations")) return json({ servers: [OFFLINE_SERVER] });
    if (url.includes("system/servers")) return json([OFFLINE_SERVER]);
    if (url.includes("system/install/session")) return json({ active: false });
    if (url.includes("migration")) return json({ runs: [] });
    // Every other call the mounted subtree makes: answer, don't hang.
    return json({});
  });
}

let container: HTMLDivElement;
let root: Root | undefined;
let errors: unknown[] = [];

beforeEach(() => {
  router.replace.mockClear();
  errors = [];
  searchParams = new URLSearchParams();
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  // Run unmount timers while the fixture still owns its window and network stubs.
  vi.useFakeTimers();
  try {
    if (root) act(() => root!.unmount());
    act(() => vi.runOnlyPendingTimers());
  } finally {
    vi.useRealTimers();
  }
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
});

async function mountOfflineServer(checkFailure: { status: number; body: unknown }, server?: Record<string, unknown>, deployMode = "docker") {
  vi.stubGlobal("fetch", stubFetch(checkFailure, server));

  await act(async () => {
    root = createRoot(container, {
      onUncaughtError: (e) => errors.push(e),
      onCaughtError: (e) => errors.push(e),
    });
    root.render(
      <I18nProvider>
        <DashboardProviders
          selfHosted={deployMode !== "cloud"}
          deployMode={deployMode}
          authMode={deployMode === "cloud" ? "cloud" : "local"}
          cloudAuthUrl=""
          cloudApiUrl=""
        >
          <ToastProvider>
            <ModalProvider>
              <ServerDetailPage params={Promise.resolve({ serverId: "srv_1" })} />
            </ModalProvider>
          </ToastProvider>
        </DashboardProviders>
      </I18nProvider>,
    );
  });
  // Let the row load + the failing health check settle.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  return container.textContent ?? "";
}

describe("GitHub on a customer-connected SSH server", () => {
  it.each(["cloud", "docker", "desktop"])("uses credentials supported by the %s controller", async mode => {
    searchParams = new URLSearchParams({ tab: "github" });
    await mountOfflineServer(CHECK_FAILURES[0]!, { ...OFFLINE_SERVER, connection: "ssh" }, mode);
    const requests = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    const status = "/api/system/servers/srv_1/github";
    expect(router.replace).toHaveBeenCalledWith("/settings?tab=git");
    expect(container.querySelector('a[href*="tab=github"]')).toBeNull();
    expect(requests().some(url => url.includes(status))).toBe(false);

    // Managing a self-hosted server credential remains an explicit operator action.
    const actions = container.querySelector<HTMLButtonElement>(`button[aria-label="${baseDictionary.actions.title}"]`)!;
    await act(async () => actions.click());
    const credentials = [...container.querySelectorAll("button")].find(button =>
      button.textContent?.trim() === baseDictionary.servers.github.title);
    if (mode === "cloud") {
      expect(credentials).toBeUndefined();
      expect(requests().some(url => url.includes(status))).toBe(false);
    } else {
      expect(credentials).toBeDefined();
      await act(async () => credentials!.click());
      expect(requests().some(url => url.endsWith(status))).toBe(true);
      const disconnect = [...document.querySelectorAll("button")].find(button =>
        button.textContent?.trim() === baseDictionary.servers.github.disconnect);
      expect(disconnect).toBeDefined();
      const revoked = () => vi.mocked(fetch).mock.calls.some(([url, init]) =>
        String(url).endsWith(status) && init?.method === "DELETE");
      expect(revoked()).toBe(false);
      await act(async () => disconnect!.click());
      expect(revoked()).toBe(true);
    }
    expect(errors).toEqual([]);
  });
});

it("renders automatic GPU and build-cache controls together with distinct identities", async () => {
  const consoleError = vi.spyOn(console, "error");
  try {
    const text = await mountOfflineServer({ status: 200, body: { ok: true, components: [] } }, {
      ...OFFLINE_SERVER,
      connection: "ssh",
      gpu: { override: null, probed: false, available: false },
      buildCacheBudgetBytes: null,
      capabilities: { buildCacheBudget: true },
    });
    expect(text).toContain(baseDictionary.servers.gpu.title);
    expect(text).toContain(baseDictionary.servers.buildCache.title);
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain("same key");
    expect(errors).toEqual([]);
  } finally {
    consoleError.mockRestore();
  }
});

it("opens project recovery from a connected Desktop server", async () => {
  await mountOfflineServer({ status: 200, body: { ok: true, components: [] } }, {
    ...OFFLINE_SERVER,
    connection: "ssh",
  }, "desktop");

  const actions = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${baseDictionary.actions.title}"]`,
  )!;
  await act(async () => actions.click());
  const recover = [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === baseDictionary.migration.entry.tab,
  );
  expect(recover).toBeDefined();

  const requestCount = vi.mocked(fetch).mock.calls.length;
  await act(async () => recover!.click());
  expect(router.replace).toHaveBeenCalledWith("/servers/srv_1?tab=migrations", { scroll: false });
  expect(vi.mocked(fetch).mock.calls.slice(requestCount).some(([url, init]) =>
    String(url).includes("/reimport") && init?.method === "POST",
  )).toBe(false);
  expect(errors).toEqual([]);
});

it.each(["cloud", "docker", "desktop"])("opens the Activity tab directly for customer SSH servers in %s", async mode => {
  searchParams = new URLSearchParams({ tab: "activity", metric: "memory" });
  await mountOfflineServer(CHECK_FAILURES[0]!, { ...OFFLINE_SERVER, connection: "ssh" }, mode);
  expect(errors).toEqual([]);
  expect(container.querySelector('a[href^="/servers/srv_1?tab=activity"]')?.textContent).toContain(baseDictionary.servers.detail.tabs.activity);
  // The inspector chunk is loaded only after the server and active tab are resolved.
  await act(async () => { await import("@/components/servers/ServerResourceInspector"); });
  const active = container.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!;
  expect(active.getAttribute("aria-label")).toBe(baseDictionary.servers.overview.memory);
  const cpu = container.querySelector<HTMLButtonElement>(`button[aria-label="${baseDictionary.servers.overview.cpu}"]`)!;
  const replace = vi.spyOn(window.history, "replaceState");
  try {
    await act(async () => cpu.click());
    expect(replace).toHaveBeenCalledWith(null, "", "/servers/srv_1?tab=activity&metric=cpu");
    expect(router.replace).not.toHaveBeenCalled();
  } finally {
    replace.mockRestore();
    window.history.replaceState(null, "", "/");
  }
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/usage/history"))).toBe(false);
});

describe("managed resources on retained server links", () => {
  it.each(["desktop", "docker"])("shows the named plan instead of a requested host terminal in %s", async deployMode => {
    searchParams = new URLSearchParams({ tab: "terminal" });
    const text = await mountOfflineServer(CHECK_FAILURES[0]!, {
      ...OFFLINE_SERVER, connection: "cloud",
      capabilities: { terminal: true, exec: true, monitor: true, networkSettings: true, hostConfiguration: false },
      managed: { id: "workspace-a", serverId: "srv_1", name: "Production", state: "running",
        subscriptionStatus: "active", planTierId: "starter", resources: { cpuCores: 2, memoryMb: 8192, diskMb: 32768 },
        projectCount: 0, operation: null, createdAt: "2026-10-01T00:00:00Z" },
    }, deployMode);
    expect(errors).toEqual([]);
    expect(container.querySelector("h1")?.textContent).toBe("Starter");
    expect(text).toContain(baseDictionary.servers.resources.capacity);
    expect(text).not.toContain(baseDictionary.servers.detail.tabs.terminal);
    expect(container.querySelector('a[href^="/servers/srv_1?tab=activity"]')).toBeNull();
    expect(container.querySelector('a[href^="/resources?tab=activity"]')).not.toBeNull();
    const calls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(calls.some(url => /terminal|managed\/(ssh|runtime-api|outbound|workloads)|system\/check|tunnels/.test(url))).toBe(false);
  });
});

describe("linked Cloud server connection recovery", () => {
  it.each(["ssh", "networking", "settings", "overview", "activity"])("shows sign-in and skips server control reads on %s", async tab => {
    searchParams = new URLSearchParams({ tab, remove: "true" });
    const text = await mountOfflineServer(CHECK_FAILURES[0]!, {
      ...OFFLINE_SERVER, connection: "cloud", capabilities: { networkSettings: true, hostConfiguration: false },
      managed: { id: "link", serverId: "srv_1", name: "Production", state: "unreachable",
        connectionIssue: "not_connected", subscriptionStatus: "unavailable", planTierId: "unknown", resources: null,
        projectCount: 0, operation: null, createdAt: "2026-10-01T00:00:00Z" },
    });
    expect(errors).toEqual([]);
    const copy = baseDictionary.servers.managedControls.cloudConnection;
    expect(text).toContain(copy.labels.not_connected);
    expect(text).toContain(copy.titles.not_connected);
    expect(text).not.toContain(baseDictionary.billing.workspaces.deleteHint);
    expect(text).not.toContain(baseDictionary.billing.workspaces.provisioned);
    expect(container.querySelector('[aria-label="Remove server"]')).toBeNull();
    const requests = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(requests.filter(url => /\/managed\/|\/usage(?:\?|$)/.test(url))).toEqual([]);
  });
});

describe("server detail page with an unreachable server", () => {
  for (const failure of CHECK_FAILURES) {
    it(`renders rather than crashing: ${failure.name}`, async () => {
      const text = await mountOfflineServer(failure);

      expect(errors).toEqual([]);
      // Proof we got past `loading` AND past the not-found branch — i.e. this is
      // the real detail page, the one that carries "Remove server".
      expect(text).toContain("prod-1");
    });
  }

  /**
   * The actual regression: the page is the ONLY place a server can be deleted
   * from, so the remove action has to be reachable while the box is down.
   */
  it("exposes the remove action for a server that is down", async () => {
    await mountOfflineServer(CHECK_FAILURES[0]!);
    expect(errors).toEqual([]);

    // "Remove server" lives behind the ⋯ overflow menu in the header. Click each
    // icon-only header button until the menu opens — which button index carries it
    // is layout detail this test shouldn't pin.
    const iconOnly = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.querySelector("svg") && !b.textContent?.trim(),
    );
    expect(iconOnly.length, "header should render icon-only buttons").toBeGreaterThan(0);

    for (const button of iconOnly) {
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      if (container.textContent?.toLowerCase().includes("remove server")) break;
    }

    expect(errors).toEqual([]);
    expect(container.textContent?.toLowerCase()).toContain("remove server");
  });

  /**
   * ?tab= is persisted by changeTab, so a reload lands back on whatever tab the
   * operator was last on. Each one has to survive the server being down too —
   * these mount entirely different subtrees (component/module update cards, the
   * terminal, exposed ports) against a host that cannot answer.
   */
  for (const tab of ["components", "migrations", "security", "terminal"]) {
    it(`survives ?tab=${tab} while the server is down`, async () => {
      searchParams = new URLSearchParams({ tab });
      const text = await mountOfflineServer(CHECK_FAILURES[0]!);

      expect(errors).toEqual([]);
      expect(text).toContain("prod-1");
    });
  }
});
