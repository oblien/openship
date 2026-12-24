// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { ModalProvider } from "@/context/ModalContext";
import { baseDictionary } from "@/i18n";
import type { Service, ServiceInput } from "@/lib/api/services";
import { DomainSettings } from "../DomainSettings";

const mocks = vi.hoisted(() => ({
  selfHosted: true,
  get: vi.fn(), update: vi.fn(), remove: vi.fn(), verify: vi.fn(), records: vi.fn(),
  refreshServices: vi.fn(), invalidate: vi.fn(), toast: vi.fn(), changed: vi.fn(),
  updateProject: vi.fn(), edge: vi.fn(), retry: vi.fn(), verifyModal: vi.fn(), cloud: vi.fn(),
  connect: vi.fn(), listDomains: vi.fn(), dnsChallenge: vi.fn(), startDnsChallenge: vi.fn(), dnsPlan: vi.fn(),
}));
let context: ReturnType<typeof import("@/context/ProjectSettingsContext").useProjectSettings>;
vi.mock("@/context/ProjectSettingsContext", () => ({ useProjectSettings: () => context }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ baseDomain: "opsh.test", selfHosted: mocks.selfHosted }) }));
vi.mock("@/context/CloudContext", () => ({ useCloud: () => ({ connected: true, requireCloud: mocks.cloud }), useDefaultDomainType: () => "custom" }));
vi.mock("@/hooks/useSystemPrepareModal", () => ({ useEdgeModal: () => mocks.edge, useVerifyModal: () => mocks.verifyModal, useRoutingRetryModal: () => mocks.retry }));
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: mocks.invalidate }));
vi.mock("@/hooks/useLocalhostForward", () => ({ useLocalhostForward: () => ({ canForward: false }) }));
vi.mock("../RoutingUnsyncedCallout", () => ({ RoutingUnsyncedCallout: () => null }));
vi.mock("../RoutingConfigCard", () => ({ RoutingConfigCard: () => <section aria-label="Project routing policy" /> }));
vi.mock("../RouteRules", () => ({ RouteRules: () => <section aria-label="Project route rules" /> }));
vi.mock("@/components/ingress/DomainIngressSettings", () => ({ DomainIngressMenu: () => null, IngressDestinationNotice: () => null }));
vi.mock("@/lib/api", async (original) => {
  const actual = await original<typeof import("@/lib/api")>();
  return {
    ...actual,
    servicesApi: { ...actual.servicesApi, get: mocks.get, update: mocks.update },
    projectsApi: { ...actual.projectsApi, update: mocks.updateProject, connectDomain: mocks.connect, getEdgeStatus: async () => ({ ready: true }), listRouteProtection: async () => ({ data: [] }), listRouteRules: async () => ({ rules: [] }) },
    deployApi: { ...actual.deployApi, checkPorts: async () => ({ data: [] }), checkOutput: async () => ({ data: [] }) },
    domainsApi: { ...actual.domainsApi, remove: mocks.remove, verify: mocks.verify, records: mocks.records,
      list: mocks.listDomains, dnsChallenge: mocks.dnsChallenge, startDnsChallenge: mocks.startDnsChallenge, dnsPlan: mocks.dnsPlan,
      previewRecords: async () => ({ data: { mode: "cloud", records: [] } }) },
  };
});

const primary = { port: 3000, domainType: "custom" as const, customDomain: "app.example.com" };
const secondary = { port: 9000, domainType: "custom" as const, customDomain: "metrics.example.com" };
const service: Service = {
  id: "svc-app", name: "app", kind: "compose", enabled: true,
  image: "example/app", build: null, ports: ["127.0.0.1:8080:3000", "9000"], volumes: [],
  dockerfile: null, buildArgs: null, dependsOn: [], environment: null, command: null, restart: null,
  exposed: true, exposedPort: "3000", domain: null, customDomain: primary.customDomain,
  domainType: "custom", publicEndpoints: [primary, secondary], sortOrder: 0,
};
const other = { ...service, id: "svc-other", name: "other", customDomain: "other.example.com",
  publicEndpoints: [{ ...primary, customDomain: "other.example.com" }] };
const copy = baseDictionary.projectDetail.services.detail.networking;
const domains = baseDictionary.projectSettings.domains;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.selfHosted = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rows = [
    { id: "dom-app", hostname: primary.customDomain, serviceId: service.id, port: 3000 },
    { id: "dom-metrics", hostname: secondary.customDomain, serviceId: service.id, port: 9000 },
    { id: "dom-other", hostname: "other.example.com", serviceId: other.id, port: 3000 },
  ].map((row) => ({ ...row, verified: true, status: "active", sslStatus: "active", domainType: "custom" }));
  context = {
    id: "project-stack",
    projectData: { id: "project-stack", name: "stack", slug: "stack", framework: "services", description: "",
      deployTarget: "cloud", activeDeploymentId: "dep-active", serviceCount: 2, domains: rows, options: { hasServer: true } },
    domainsData: { domains: rows, isLoading: false, error: null },
    servicesData: { services: structuredClone([other, service]), isLoading: false, error: null },
    buildData: { hasServer: true, productionPort: "3000" },
    access: { kind: "none", url: null, host: null, isLocal: false, urls: [] },
    refreshServices: mocks.refreshServices,
    updateDomains: (next: Parameters<typeof context.updateDomains>[0]) => { context.domainsData.domains = next; },
    setProjectData: vi.fn(), setPendingDomainAction: vi.fn(), pendingDomainAction: null,
  } as unknown as typeof context;
  mocks.get.mockImplementation(async (_projectId: string, id: string) => ({
    success: true, service: structuredClone(context.servicesData.services.find((item) => item.id === id)),
  }));
  mocks.update.mockImplementation(async (_projectId: string, id: string, patch: Partial<ServiceInput>) => {
    context.servicesData.services = context.servicesData.services.map((item) => item.id === id ? { ...item, ...patch } as Service : item);
    return { success: true };
  });
  mocks.refreshServices.mockImplementation(async () => context.servicesData.services);
  mocks.cloud.mockResolvedValue(true);
  mocks.remove.mockResolvedValue({ success: true });
  mocks.verify.mockResolvedValue({ verified: true, sslStatus: "active" });
  mocks.records.mockResolvedValue({ data: { mode: "cloud", records: [] } });
  mocks.dnsChallenge.mockResolvedValue({ data: null });
  mocks.dnsPlan.mockResolvedValue({ data: { status: "none", records: [] } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function render(scope: { serviceId: string; port?: number; add?: boolean } | null = { serviceId: service.id }, applicationScope = false) {
  await act(async () => root.render(<I18nProvider><ModalProvider>
    <DomainSettings applicationScope={applicationScope} serviceScope={scope ?? undefined} onRoutesChanged={mocks.changed} />
  </ModalProvider></I18nProvider>));
}
function button(label: string) {
  const match = [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
  expect(match, `button ${label}`).toBeDefined();
  return match!;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function selectManualDns() {
  await act(async () => host.querySelector<HTMLInputElement>('input[type="radio"][value="manual"]')!.click());
}
function field(label: string) {
  const linked = [...host.querySelectorAll("label")].find(item => item.textContent?.trim() === label)?.htmlFor;
  return [...host.querySelectorAll("input")].find(item =>
    (linked && item.id === linked) || item.getAttribute("aria-label") === label || item.placeholder === label);
}
async function input(label: string, value: string) {
  const element = field(label)!;
  expect(element, `input ${label}`).toBeDefined();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submitAdd() { await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); }

describe("service domain controls", () => {
  it("shows every routed port for this service without leaking a sibling's domains", async () => {
    await render();
    expect(host.textContent).toContain("app.example.com");
    expect(host.textContent).toContain("metrics.example.com");
    expect(host.textContent).not.toContain("other.example.com");
  });

  it("opens the selected port and lets the user see all service ports", async () => {
    await render({ serviceId: service.id, port: 9000 });
    expect(host.textContent).toContain("metrics.example.com");
    expect(host.textContent).not.toContain("app.example.com");
    await act(async () => {
      const select = host.querySelector("select")!;
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("app.example.com");
    expect(host.textContent).not.toContain("other.example.com");
  });

  it.each(["cloud", "server"] as const)(
    "adds a %s service hostname and starts the shared HTTPS check without replacing existing routes",
    async (target) => {
      context.projectData.deployTarget = target;
      await render({ serviceId: service.id, port: 3000, add: true });
      await click(domains.addRoute.custom);
      await selectManualDns();
      await input(domains.add.domainName, "www.example.com");
      expect(host.querySelector('input[aria-label="Exposed port"]')).toBeNull();
      expect(host.textContent).toContain("3000");
      await submitAdd();
      expect(mocks.update).toHaveBeenCalledOnce();
      const [projectId, id, patch] = mocks.update.mock.calls[0];
      expect([projectId, id]).toEqual(["project-stack", service.id]);
      expect(patch.publicEndpoints).toEqual([
        primary,
        secondary,
        { ...primary, customDomain: "www.example.com" },
      ]);
      expect(patch.customDomain).toBe(primary.customDomain);
      expect(mocks.updateProject).not.toHaveBeenCalled();
      expect(mocks.edge).not.toHaveBeenCalled();
      expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(
        "project-stack",
        expect.objectContaining({ onSession: expect.any(Function) }),
      );
      expect(mocks.changed).toHaveBeenCalledOnce();
    },
  );

  it("prepares the edge once for a first service route instead of racing another HTTPS operation", async () => {
    context.projectData.deployTarget = "server";
    context.domainsData.domains = [];
    context.projectData.domains = [];
    context.projectData.publicEndpoints = [];
    context.servicesData.services = [
      { ...service, exposed: false, publicEndpoints: [], customDomain: null },
    ];
    await render({ serviceId: service.id, port: 3000, add: true });
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, "first.example.com");
    await submitAdd();
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([
      { ...primary, customDomain: "first.example.com" },
    ]);
    expect(mocks.edge).toHaveBeenCalledExactlyOnceWith(
      "project-stack",
      expect.objectContaining({ onSettled: expect.any(Function) }),
    );
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("uses the same HTTPS completion after a project-level domain save", async () => {
    context.projectData.deployTarget = "server";
    context.projectData.framework = "nextjs";
    context.projectData.serviceCount = 0;
    context.servicesData.services = [];
    const domain = {
      id: "new-project-domain",
      hostname: "project.example.com",
    };
    mocks.connect.mockResolvedValue({ success: true, domain });
    await render(null);
    await click(domains.actions.addDomain);
    await input(domains.add.customPlaceholder, domain.hostname);
    await click(domains.add.submit);
    expect(mocks.updateProject.mock.calls[0][1].publicEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ customDomain: domain.hostname, port: 3000 }),
      ]),
    );
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(
      "project-stack",
      expect.objectContaining({ onSession: expect.any(Function) }),
    );
  });

  it.each([primary.customDomain, "renamed.example.com"])(
    "compares the saved project hostname before checking HTTPS for %s",
    async (hostname) => {
      context.projectData.deployTarget = "server";
      context.projectData.framework = "nextjs";
      context.projectData.serviceCount = 0;
      context.projectData.publicEndpoints = [primary];
      context.servicesData.services = [];
      context.domainsData.domains = [
        { ...context.domainsData.domains[0], serviceId: null },
      ];
      await render(null);
      await click(`${copy.manage} ${primary.customDomain}`);
      await click(domains.menu.editRoute);
      const field = [...host.querySelectorAll("input")].find(
        (input) => input.value === primary.customDomain,
      )!;
      expect(field).toBeDefined();
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(field, hostname);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(domains.edit.save);
      expect(mocks.updateProject.mock.calls[0][1].publicEndpoints).toEqual([
        expect.objectContaining({ customDomain: hostname }),
      ]);
      expect(mocks.retry).toHaveBeenCalledTimes(
        hostname === primary.customDomain ? 0 : 1,
      );
    },
  );

  it("saves an undeployed service route without starting edge or certificate execution", async () => {
    context.projectData.deployTarget = "server";
    context.projectData.activeDeploymentId = null;
    await render({ serviceId: service.id, port: 3000, add: true });
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, "later.example.com");
    await submitAdd();
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.edge).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("adds a managed free hostname without retrying certificates for existing custom siblings", async () => {
    await render({ serviceId: service.id, port: 3000, add: true });
    await input(domains.add.domainName, "new-api");
    await submitAdd();
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([
      primary,
      secondary,
      { port: 3000, domainType: "free", domain: "new-api" },
    ]);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.edge).not.toHaveBeenCalled();
  });

  it("rejects an existing service hostname without saving or retrying HTTPS", async () => {
    await render({ serviceId: service.id, port: 3000, add: true });
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, primary.customDomain);
    await submitAdd();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.edge).not.toHaveBeenCalled();
    expect(host.querySelector("form")).not.toBeNull();
  });

  it("opens inline HTTPS setup for the persisted wildcard service domain without starting an order", async () => {
    context.projectData.deployTarget = "server";
    const wildcard = { id: "dom-wildcard", hostname: "*.tenant.example.com", serviceId: service.id,
      verified: false, status: "pending", domainType: "custom", sslStatus: "none", sslChallenge: "dns-01", isPrimary: false };
    mocks.listDomains.mockResolvedValue({ data: [...context.domainsData.domains, wildcard] });
    await render({ serviceId: service.id, port: 3000, add: true });
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, wildcard.hostname);
    await submitAdd();
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([primary, secondary, { ...primary, customDomain: wildcard.hostname }]);
    expect(host.querySelector(`section[aria-label="${domains.wildcard.title}: ${wildcard.hostname}"]`)).not.toBeNull();
    expect(mocks.dnsChallenge).toHaveBeenCalledWith(wildcard.id);
    expect(mocks.startDnsChallenge).not.toHaveBeenCalled();
    expect(mocks.verifyModal).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(host.querySelector('a[href="https://*.tenant.example.com"]')).toBeNull();
  });

  it("adds a project wildcard with DNS-01 and no www sibling after www was previously selected", async () => {
    context.projectData.deployTarget = "server";
    context.projectData.framework = "nextjs";
    context.projectData.serviceCount = 0;
    context.servicesData.services = [];
    context.domainsData.domains = [];
    const wildcard = { id: "dom-project-wildcard", hostname: "*.project.example.com", sslChallenge: "dns-01" };
    mocks.connect.mockResolvedValue({ success: true, domain: wildcard, records: { records: [] } });
    mocks.updateProject.mockResolvedValue({ success: true });
    await render(null);
    await click(domains.actions.addDomain);
    await click(domains.add.includeWww);
    await input(domains.add.customPlaceholder, wildcard.hostname);
    expect(button(domains.add.includeWww).disabled).toBe(true);
    await click(domains.add.submit);
    expect(mocks.connect).toHaveBeenCalledWith("project-stack", expect.objectContaining({
      domain: wildcard.hostname, includeWww: false, sslChallenge: "dns-01",
    }));
    const endpoints = mocks.updateProject.mock.calls[0][1].publicEndpoints;
    expect(endpoints.filter((endpoint: { customDomain?: string }) => endpoint.customDomain?.endsWith("project.example.com")))
      .toEqual([{ port: 3000, domainType: "custom", customDomain: wildcard.hostname }]);
    expect(host.querySelector(`section[aria-label="${domains.wildcard.title}: ${wildcard.hostname}"]`)).not.toBeNull();
    expect(mocks.dnsChallenge).toHaveBeenCalledWith(wildcard.id);
    expect(mocks.startDnsChallenge).not.toHaveBeenCalled();
  });

  it("keeps the add form and its values when the API rejects the change", async () => {
    mocks.update.mockRejectedValue(new Error("Domain is already in use"));
    await render({ serviceId: service.id, port: 9000, add: true });
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, "new.example.com");
    await submitAdd();
    expect(host.querySelector("form")).not.toBeNull();
    expect(field(domains.add.domainName)?.value).toBe("new.example.com");
    expect(mocks.toast).toHaveBeenCalledWith("Domain is already in use", "error");
    expect(mocks.changed).not.toHaveBeenCalled();
    expect(mocks.edge).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("edits the selected secondary route while preserving its primary and newly added siblings", async () => {
    await render({ serviceId: service.id, port: 9000 });
    await click(`${copy.manage} metrics.example.com`);
    await click(domains.menu.editRoute);
    const old = [...host.querySelectorAll("input")].find((element) => element.value === "metrics.example.com")!;
    expect(old).toBeDefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(old, "monitor.example.com");
      old.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const fresh = { port: 4000, domainType: "custom" as const, customDomain: "fresh.example.com" };
    mocks.get.mockResolvedValue({ success: true, service: { ...service, publicEndpoints: [primary, secondary, fresh] } });
    await click(domains.editRoute.save);
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([primary, { ...secondary, customDomain: "monitor.example.com", redirectTo: "" }, fresh]);
  });

  it("removes the correct persisted domain and refreshes the service", async () => {
    await render({ serviceId: service.id, port: 9000 });
    await click(`${copy.manage} metrics.example.com`);
    await click("Remove route");
    await click("Remove route");
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("dom-metrics");
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.refreshServices).toHaveBeenCalled();
    expect(mocks.changed).toHaveBeenCalledOnce();
  });

  it("removes an unclaimed service endpoint without changing project routes", async () => {
    context.domainsData.domains = context.domainsData.domains.filter((row) => row.id !== "dom-metrics");
    await render({ serviceId: service.id, port: 9000 });
    await click(`${copy.manage} metrics.example.com`);
    await click("Remove route");
    await click("Remove route");
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([primary]);
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("clears the last pending route without recreating it from legacy fields", async () => {
    context.domainsData.domains = [];
    context.servicesData.services = [{ ...service, publicEndpoints: [primary] }, other];
    await render();
    await click(`${copy.manage} app.example.com`);
    await click("Remove route");
    await click("Remove route");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith("project-stack", service.id, {
      publicEndpoints: [], exposed: false, exposedPort: "", domainType: "free", domain: "", customDomain: "",
    });
    expect(host.textContent).not.toContain("app.example.com");
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it.each(["page", "sidebar"] as const)("prefills the first domain's service and container port from the %s action", async (entry) => {
    const webmail = { ...service, name: "webmail", ports: [], exposed: false, exposedPort: "4080",
      domain: null, customDomain: null, publicEndpoints: [] };
    Object.assign(context.projectData, { activeDeploymentId: null, serviceCount: 1, publicEndpoints: [], domains: [] });
    context.domainsData.domains = [];
    context.servicesData = { ...context.servicesData, isLoading: true, services: [] };
    if (entry === "sidebar") context.pendingDomainAction = "add";
    await render(null);
    context.servicesData = { ...context.servicesData, isLoading: false, services: [webmail] };
    await render(null);
    if (entry === "page") await click(domains.actions.addDomain);
    expect(button(copy.service).textContent).toContain("webmail");
    const port = () => host.querySelector<HTMLInputElement>('input[aria-label="Exposed port"]')?.value;
    expect(port()).toBe("4080");
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, "mail.example.com");
    await render(null);
    expect(port()).toBe("4080");
    await submitAdd();
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith("project-stack", webmail.id, expect.objectContaining({
      publicEndpoints: [{ port: 4080, domainType: "custom", customDomain: "mail.example.com" }],
    }));
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("keeps the project Routes page complete and requires a service for ambiguous ports", async () => {
    await render(null);
    expect(host.textContent).toContain("app.example.com");
    expect(host.textContent).toContain("metrics.example.com");
    expect(host.textContent).toContain("other.example.com");
    await click(domains.actions.addDomain);
    await click(domains.addRoute.custom);
    await selectManualDns();
    await input(domains.add.domainName, "another.example.com");
    await input(baseDictionary.widgets.routing.settingsCard.exposedPort, "3000");
    await submitAdd();
    expect(mocks.update).not.toHaveBeenCalled();
    const selectService = async (label: string) => {
      await click(copy.service);
      const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((element) => element.textContent?.startsWith(label));
      expect(option).toBeDefined();
      await act(async () => option!.click());
    };
    await selectService(service.name);
    const port = host.querySelector<HTMLInputElement>(`input[aria-label="${baseDictionary.widgets.routing.settingsCard.exposedPort}"]`)!;
    expect(port.value).toBe("3000");
    await selectService(copy.selectService);
    expect(port.value).toBe("");
    await selectService(service.name);
    await submitAdd();
    expect(mocks.update.mock.calls[0].slice(0, 2)).toEqual(["project-stack", service.id]);
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([primary, secondary, { ...primary, customDomain: "another.example.com" }]);
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it.each([
    { exposedPort: "4080", ports: ["3000:8080", "53/udp"], expected: "4080" },
    { exposedPort: null, ports: ["127.0.0.1:4080:8080", "53/udp"], expected: "8080" },
    { exposedPort: null, ports: ["3000", "8080"], expected: "" },
    { exposedPort: null, ports: ["53/udp"], expected: "" },
  ])("uses the service's container port and keeps manual edits for $ports ($exposedPort)", async ({ exposedPort, ports, expected }) => {
    context.servicesData.services = [{ ...service, ports, exposedPort, exposed: false,
      publicEndpoints: [], domain: null, customDomain: null }];
    await render(null);
    await click(domains.actions.addDomain);
    const label = baseDictionary.widgets.routing.settingsCard.exposedPort;
    const port = () => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value;
    expect(port()).toBe(expected);
    await input(label, "5050");
    await render(null);
    expect(port()).toBe("5050");
    await input(label, "");
    expect(port()).toBe("");
  });

  it("verifies a Cloud-owned domain through Oblien even on a self-hosted dashboard", async () => {
    context.domainsData.domains.find((row) => row.id === "dom-metrics").verified = false;
    await render({ serviceId: service.id, port: 9000 });
    await click(domains.menu.verify);
    expect(mocks.verify).toHaveBeenCalledExactlyOnceWith("dom-metrics");
    expect(mocks.verifyModal).not.toHaveBeenCalled();
  });

  it("opens setup automatically for a service with no domains and never falls back to another service", async () => {
    context.servicesData.services = [{ ...service, publicEndpoints: [], exposed: false, domain: null, customDomain: null, domainType: null }, other];
    await render({ serviceId: service.id, port: 3000 });
    expect(host.querySelector("form")).not.toBeNull();
    expect(host.textContent).not.toContain("other.example.com");
  });

  it("shows an unavailable service instead of the project's other domains", async () => {
    await render({ serviceId: "deleted-service", port: 3000, add: true });
    expect(host.textContent).toContain(copy.serviceUnavailable);
    expect(host.textContent).not.toContain("other.example.com");
    expect(host.querySelector("form")).toBeNull();
  });
});

it.each(["cloud", "server"] as const)("adds apex and www together on %s through the shared form", async target => {
  context.projectData.deployTarget = target;
  await render({ serviceId: service.id, port: 3000, add: true });
  await click(domains.addRoute.custom);
  await selectManualDns();
  await input(domains.add.domainName, "example.com");
  await click(domains.add.includeWww);
  expect(host.textContent).toContain("www.example.com → example.com");
  await submitAdd();
  expect(mocks.update).toHaveBeenCalledOnce();
  expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([
    primary, secondary,
    { port: 3000, domainType: "custom", customDomain: "example.com" },
    { port: 3000, domainType: "custom", customDomain: "www.example.com", redirectTo: "example.com", redirectStatus: 301 },
  ]);
  expect(mocks.retry).toHaveBeenCalledOnce();
});

it("edits an existing service domain into a redirect without changing its siblings", async () => {
  await render();
  await click(`${copy.manage} ${secondary.customDomain}`);
  await click(domains.menu.editRoute);
  await click(baseDictionary.widgets.routing.settingsCard.redirectTo);
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    .find(item => item.textContent?.includes(primary.customDomain));
  expect(option).toBeDefined();
  await act(async () => option!.click());
  await click(domains.editRoute.save);
  expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([
    primary, { ...secondary, redirectTo: primary.customDomain, redirectStatus: 301 },
  ]);
});

describe("www on saved routes", () => {
  const apex = { ...primary, customDomain: "example.com" };
  const www = { ...apex, customDomain: "www.example.com", redirectTo: "example.com", redirectStatus: 301 };

  function savedRoutes(routes: NonNullable<Service["publicEndpoints"]>, target: "cloud" | "server" = "cloud") {
    mocks.selfHosted = target !== "cloud";
    context.projectData.deployTarget = target;
    context.servicesData.services = [{ ...service, publicEndpoints: routes, customDomain: routes[0].customDomain ?? null }, other];
    const rows = routes.map((route, i) => ({
      id: `dom-saved-${i}`, hostname: route.customDomain ?? "", domain: route.customDomain ?? "", domainType: "custom" as const, serviceId: service.id,
      port: route.port, redirectTo: route.redirectTo, redirectStatus: route.redirectStatus,
      verified: true, status: "active", sslStatus: "active", isPrimary: i === 0,
    }));
    context.domainsData.domains = rows;
    context.projectData.domains = rows;
  }

  async function edit(hostname = apex.customDomain) {
    await click(`${copy.manage} ${hostname}`);
    await click(domains.menu.editRoute);
  }

  it.each(["cloud", "server"] as const)("adds www to a running %s service in one routing update and starts HTTPS verification", async target => {
    savedRoutes([apex, secondary], target);
    await render();
    await edit();
    await click(domains.add.includeWww);
    expect(mocks.update).not.toHaveBeenCalled();
    await click(domains.editRoute.save);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith("project-stack", service.id, expect.objectContaining({
      publicEndpoints: [{ ...apex, redirectTo: "" }, www, secondary], exposed: true, exposedPort: "3000", customDomain: apex.customDomain,
    }));
    expect(context.servicesData.services.find(item => item.id === other.id)).toEqual(other);
    expect(mocks.retry).toHaveBeenCalledOnce();
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it.each(["cloud", "server"] as const)("removes only the www alias from a running %s service", async target => {
    savedRoutes([apex, www, secondary], target);
    await render();
    await edit();
    expect(button(domains.add.includeWww).getAttribute("aria-checked")).toBe("true");
    await click(domains.add.includeWww);
    await click(domains.editRoute.save);
    expect(mocks.update.mock.calls[0][2]).toMatchObject({ publicEndpoints: [{ ...apex, redirectTo: "" }, secondary], customDomain: apex.customDomain });
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("changes the canonical hostname and preserves unrelated ports in one save", async () => {
    savedRoutes([apex, www, secondary]);
    await render();
    await edit();
    await click(baseDictionary.widgets.routing.publicEndpoints.domainBehavior);
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find(item => item.textContent?.includes("www.example.com as primary"));
    expect(option).toBeDefined();
    await act(async () => option!.click());
    await click(domains.editRoute.save);
    expect(mocks.update.mock.calls[0][2]).toMatchObject({
      publicEndpoints: [
        { ...apex, customDomain: "www.example.com", redirectTo: "" },
        { ...apex, redirectTo: "www.example.com", redirectStatus: 301 }, secondary,
      ], customDomain: "www.example.com", exposedPort: "3000",
    });
  });

  it.each(["app.example.com", "*.example.com"])("does not offer www for %s", async hostname => {
    savedRoutes([{ ...apex, customDomain: hostname }]);
    await render();
    await edit(hostname);
    expect(host.querySelector(`[aria-label="${domains.add.includeWww}"]`)).toBeNull();
  });

  it("keeps fresh changes to an unrelated hostname when saving www", async () => {
    savedRoutes([apex, secondary]);
    await render();
    await edit();
    const latest = { ...secondary, port: 9100 };
    context.servicesData.services[0].publicEndpoints = [apex, latest];
    await click(domains.add.includeWww);
    await click(domains.editRoute.save);
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([{ ...apex, redirectTo: "" }, www, latest]);
  });

  it("loads legacy domain-row redirects and explicitly clears them when serving both hosts", async () => {
    savedRoutes([apex, { ...apex, customDomain: www.customDomain }, secondary]);
    Object.assign(context.domainsData.domains[1], { redirectTo: apex.customDomain, redirectStatus: 308 });
    await render();
    await edit();
    const routing = baseDictionary.widgets.routing.publicEndpoints;
    expect(button(routing.domainBehavior).textContent).toContain("example.com as primary");
    expect(button(domains.editRoute.save).disabled).toBe(true);
    await click(routing.domainBehavior);
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find(item => item.textContent?.includes(routing.serveBoth));
    expect(option).toBeDefined();
    await act(async () => option!.click());
    await click(domains.editRoute.save);
    expect(mocks.update.mock.calls[0][2].publicEndpoints).toEqual([
      { ...apex, redirectTo: "" },
      { ...apex, customDomain: www.customDomain, redirectTo: "" },
      secondary,
    ]);
  });

  it.each(["changed", "claimed"])("refuses a stale save if the edited pair was %s while the editor was open", async change => {
    savedRoutes([apex, secondary]);
    await render();
    await edit();
    context.servicesData.services[0].publicEndpoints = change === "changed"
      ? [{ ...apex, port: 4040 }, secondary]
      : [apex, secondary, { ...apex, customDomain: "www.example.com", port: 8080 }];
    await click(domains.add.includeWww);
    await click(domains.editRoute.save);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.toast.mock.calls.at(-1)?.[1]).toBe("error");
    expect(button(domains.add.includeWww).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the draft after the backend rejects a domain conflict", async () => {
    savedRoutes([apex, secondary]);
    mocks.update.mockRejectedValueOnce(new Error("Hostname is already in use"));
    await render();
    await edit();
    await click(domains.add.includeWww);
    await click(domains.editRoute.save);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.toast.mock.calls.at(-1)?.[1]).toBe("error");
    expect(button(domains.add.includeWww).getAttribute("aria-checked")).toBe("true");
    expect(context.servicesData.services[0].publicEndpoints).toEqual([apex, secondary]);
  });

  it.each(["cloud", "server"] as const)("adds www to saved %s project routes through the existing project update", async target => {
    savedRoutes([apex], target);
    context.projectData.framework = "nextjs";
    context.projectData.serviceCount = 0;
    context.projectData.publicEndpoints = [apex];
    context.servicesData.services = [];
    context.domainsData.domains = context.domainsData.domains.map(row => ({ ...row, serviceId: undefined }));
    await render(null, true);
    await click(`${copy.manage} ${apex.customDomain}`);
    await click(domains.menu.editRoute);
    await click(domains.add.includeWww);
    expect(mocks.updateProject).not.toHaveBeenCalled();
    await click(domains.edit.save);
    expect(mocks.updateProject).toHaveBeenCalledExactlyOnceWith("project-stack", expect.objectContaining({ publicEndpoints: [apex, www] }));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.retry).toHaveBeenCalledOnce();
  });
});


describe("application domain ownership", () => {
  it.each([false, true])("keeps project routing policy outside the app with backing service=%s", async (backing) => {
    context.projectData.framework = "nextjs";
    context.projectData.deployTarget = "server";
    context.projectData.publicEndpoints = [primary];
    context.servicesData.services = backing ? [service, other] : [other];
    if (!backing) context.domainsData.domains = context.domainsData.domains.map(row => row.serviceId === service.id ? { ...row, serviceId: undefined } : row);
    await render(backing ? { serviceId: service.id } : null, true);
    expect(host.textContent).toContain("app.example.com");
    expect(host.textContent).not.toContain("other.example.com");
    expect(host.querySelector('[aria-label="Project routing policy"]')).toBeNull();
    expect(host.querySelector('[aria-label="Project route rules"]')).toBeNull();
  });

  it("keeps project Domains focused on hostnames with routing and access in their own tabs", async () => {
    context.projectData.deployTarget = "server";
    await render(null);
    expect(host.querySelector('[aria-label="Project routing policy"]')).toBeNull();
    expect(host.querySelector('[aria-label="Project route rules"]')).toBeNull();
    expect(host.textContent).toContain("other.example.com");
    expect(host.textContent).toContain("app.example.com");
  });
});
