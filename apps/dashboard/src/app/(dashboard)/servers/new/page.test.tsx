// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { PlatformProvider } from "@/context/PlatformContext";
import { baseDictionary } from "@/i18n";
import { setActiveOrganizationId } from "@/lib/api/client";
import AddServerPage from "./page";
import { ComputeDestinations } from "@/components/providers/ComputeDestinations";
import { ServerProviderPicker } from "@/components/servers/ServerProviderPicker";

const h = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  providers: vi.fn(),
  credentials: vi.fn(),
  authorize: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  attach: vi.fn(),
  purchaseProviders: vi.fn(),
  installSession: vi.fn(),
  checkServer: vi.fn(),
  startInstall: vi.fn(),
  getServer: vi.fn(),
  openManaged: vi.fn(),
  inventory: vi.fn(),
}));
vi.mock("@/lib/api/compute-destinations", () => ({ listComputeMachines: h.inventory }));
vi.mock("@/utils/authWindow", () => ({
  openAuthWindow: () => ({ popup: window, navigate: h.navigate, onClose: vi.fn(), close: h.close }),
}));
vi.mock("@/lib/api/credentials", () => ({ credentialsApi: {
  providers: h.providers, list: h.credentials, authorize: h.authorize,
} }));
vi.mock("@/lib/api/system", () => ({ systemApi: { serverPurchaseProviders: h.purchaseProviders, createServerEntry: h.attach } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/lib/api", () => ({
  systemApi: { buildServers: async () => ({ servers: [], canRegister: true }), getInstallSession: h.installSession, getServerById: h.getServer, checkServer: h.checkServer },
  getApiErrorMessage: (error: Error) => error.message,
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/hooks/useSetupStream", () => ({
  useSetupStream: () => ({ disconnect: vi.fn(), startInstall: h.startInstall, components: [], logs: [] }),
}));
vi.mock("@/components/servers/server-form", () => ({
  ServerForm: ({ server, defaults }: { server?: { sshHost: string }; defaults?: { sshHost: string } }) =>
    <label>Connected server form<input aria-label="SSH host" defaultValue={server?.sshHost ?? defaults?.sshHost ?? ""} /></label>,
}));
vi.mock("@/components/servers/add-server-modal", () => ({
  useAddServerModal: (options: { initialMode: string }) => {
    expect(options.initialMode).toBe("managed");
    return h.openManaged;
  },
}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/servers/new");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setActiveOrganizationId(null);
  h.installSession.mockResolvedValue(null);
  h.providers.mockResolvedValue({ data: [] });
  h.credentials.mockResolvedValue({ data: [] });
  h.purchaseProviders.mockResolvedValue([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  setActiveOrganizationId(null);
  host.remove();
  vi.unstubAllGlobals();
});

it("discards the previous workspace’s installation lookup after switching", async () => {
  let finish!: (value: unknown) => void;
  h.installSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(false);
  await act(async () => setActiveOrganizationId("second-workspace"));
  await act(async () => finish({ active: true, status: "running", serverId: "previous-server" }));
  expect(h.getServer).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')?.value).toBe("");
});
async function render(selfHosted: boolean, view = <AddServerPage />) {
  await act(async () =>
    root.render(
      <I18nProvider>
        <PlatformProvider selfHosted={selfHosted}>
          {view}
        </PlatformProvider>
      </I18nProvider>,
    ),
  );
}
it.each([false, true])("opens managed plans from one compact action while retaining the connection form (selfHosted=%s)", async (selfHosted) => {
  await render(selfHosted);
  expect(host.textContent).toContain("Connected server form");
  const input = host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')!;
  input.value = "192.0.2.42";
  const aside = host.querySelector("aside")!;
  expect([...aside.querySelectorAll("a")].map(link => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Oblien", "/providers/oblien/compute?from=servers"],
    ["AWS", "/providers/aws/compute?from=servers"],
    ["Azure", "/providers/azure/compute?from=servers"],
    ["Google Cloud", "/providers/gcp/compute?from=servers"],
    ["Hetzner Cloud", "/servers/new?provider=hetzner-cloud#server-connection"],
    ["DigitalOcean", "/servers/new?provider=digitalocean#server-connection"],
    ["OVHcloud", "/servers/new?provider=ovh#server-connection"],
  ]);
  expect(h.providers).not.toHaveBeenCalled();
  expect(h.purchaseProviders).not.toHaveBeenCalled();
  const actions = [...host.querySelectorAll("button")].filter(button =>
    button.textContent?.includes(baseDictionary.servers.acquire.managed.label),
  );
  expect(actions).toHaveLength(1);
  expect(host.textContent).not.toContain(baseDictionary.servers.acquire.connected.description);
  await act(async () => actions[0]!.click());
  expect(h.openManaged).toHaveBeenCalledOnce();
  expect(h.push).not.toHaveBeenCalled();
  expect(host.querySelector('input[aria-label="SSH host"]')).toBe(input);
  expect(input.value).toBe("192.0.2.42");
});

it("reuses the selected Oblien grant after the user chooses to connect", async () => {
  window.history.replaceState(null, "", "/providers/oblien/compute?credentialId=saved-vm&from=account");
  h.providers.mockResolvedValue({ data: [{ id: "oblien", authorization: { available: true } }] });
  h.credentials.mockResolvedValue({ data: [{ id: "saved-vm", name: "Production", status: "active", provider: "oblien", publicFields: { vmId: "vm-1", vmName: "Production", authorization: "oauth" } }] });
  h.attach.mockResolvedValue({ id: "registered" });
  await render(true, <ComputeDestinations initialProvider="oblien" initialCredential="saved-vm" fromAccount />);
  expect(host.querySelector("header a")?.getAttribute("href")).toBe("/providers/oblien?account=saved-vm");
  expect(host.querySelector('input[aria-label="SSH host"]')).toBeNull();
  expect(h.attach).not.toHaveBeenCalled();
  const attach = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Connect existing · Production"));
  expect(attach).toBeDefined();
  await act(async () => attach!.click());
  expect(h.attach).toHaveBeenCalledExactlyOnceWith({ oblienCredentialId: "saved-vm" });
  expect(h.push).toHaveBeenCalledWith("/servers/registered");
});

const vm = {
  id: "grant-1", provider: "oblien", status: "active", name: "Production",
  publicFields: { vmId: "vm-1", vmName: "Web server", authorization: "oauth" },
};

function enableOblien() {
  h.providers.mockResolvedValue({ data: [{ id: "oblien", authorization: { available: true } }] });
  h.authorize.mockResolvedValue({ state: "vm-flow", url: "https://api.oblien.com/v2/oauth/authorize" });
}

function approveVm() {
  window.dispatchEvent(new MessageEvent("message", {
    origin: window.location.origin, source: window,
    data: { type: "openship:connection", state: "vm-flow", credentialId: vm.id },
  }));
}

const action = (label: string) =>
  [...host.querySelectorAll("button")].find(button => button.textContent === label)!;

it.each([true, false])("creates a customer VM through the provider and only retries attachment after consent (selfHosted=%s)", async selfHosted => {
  enableOblien();
  const copy = baseDictionary.servers.providerPicker;
  h.credentials.mockResolvedValue({ data: [{ ...vm, id: "prior" }] });
  await render(selfHosted, <ComputeDestinations initialProvider="oblien" initialIntent="create" initialCredential="prior" />);
  expect(host.querySelector('input:checked')?.parentElement?.textContent).toBe(baseDictionary.servers.compute.inventory.create);
  expect(host.textContent).toContain(copy.createHint);
  expect(h.authorize).not.toHaveBeenCalled();
  expect(h.purchaseProviders).not.toHaveBeenCalled();
  const create = action(copy.continue.replace("{provider}", "Oblien"));
  await act(async () => { create.click(); create.click(); });
  expect(h.authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "oblien", setup: "new" }));
  expect(h.navigate).toHaveBeenCalledOnce();
  expect(h.attach).not.toHaveBeenCalled();
  h.credentials.mockResolvedValue({ data: [vm] });
  h.attach.mockRejectedValueOnce(new Error("Runtime starting")).mockResolvedValueOnce({ id: "registered" });
  await act(async () => approveVm());
  expect(h.attach).toHaveBeenCalledExactlyOnceWith({ oblienCredentialId: vm.id });
  expect(host.textContent).toContain("Web server");
  expect(host.textContent).toContain("Runtime starting");
  expect(h.push).not.toHaveBeenCalled();
  await act(async () => action(baseDictionary.servers.networks.retry).click());
  expect(h.authorize).toHaveBeenCalledOnce();
  expect(h.attach).toHaveBeenCalledTimes(2);
  expect(h.attach).toHaveBeenLastCalledWith({ oblienCredentialId: vm.id });
  expect(h.push).toHaveBeenCalledWith("/servers/registered");
});

it("uses an existing VM request and drops an approval after a workspace switch", async () => {
  enableOblien();
  await render(true, <ComputeDestinations initialProvider="oblien" initialIntent="connect" />);
  await act(async () => action(baseDictionary.servers.providerPicker.choose).click());
  expect(h.authorize.mock.calls[0]?.[0].setup).toBeUndefined();
  await act(async () => setActiveOrganizationId("other"));
  h.credentials.mockResolvedValue({ data: [vm] });
  await act(async () => approveVm());
  expect(h.close).toHaveBeenCalled();
  expect(h.attach).not.toHaveBeenCalled();
});

it("ignores a missing selected grant and never silently attaches another machine", async () => {
  enableOblien();
  h.credentials.mockResolvedValue({ data: [vm] });
  await render(true, <ComputeDestinations initialProvider="oblien" initialCredential="deleted" />);
  expect(host.textContent).toContain(baseDictionary.servers.compute.inventory.unavailable);
  expect(action(baseDictionary.servers.providerPicker.choose).disabled).toBe(true);
  expect(h.authorize).not.toHaveBeenCalled();
  expect(h.attach).not.toHaveBeenCalled();
});

it("requires the callback to identify the exact VM grant even if a name matches", async () => {
  enableOblien();
  await render(true, <ComputeDestinations initialProvider="oblien" initialIntent="connect" />);
  await act(async () => action(baseDictionary.servers.providerPicker.choose).click());
  h.credentials.mockResolvedValue({ data: [{ ...vm, name: h.authorize.mock.calls[0]?.[0].name }] });
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      origin: window.location.origin, source: window,
      data: { type: "openship:connection", state: "vm-flow" },
    }));
  });
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(h.attach).not.toHaveBeenCalled();
});

it("keeps failed grant discovery retryable, separate from an unavailable provider", async () => {
  enableOblien();
  h.credentials.mockRejectedValueOnce(new Error("Unavailable"));
  await render(true, <ComputeDestinations initialProvider="oblien" />);
  expect(host.textContent).not.toContain(baseDictionary.servers.providerPicker.oblienSsh);
  await act(async () => action(baseDictionary.servers.networks.retry).click());
  expect(host.textContent).toContain(baseDictionary.servers.providerPicker.createHint);
});

it("opens the ordinary component setup for an already registered server", async () => {
  window.history.replaceState(null, "", "/servers/new?setup=server-42");
  h.getServer.mockResolvedValue({ id: "server-42", name: "Production", sshHost: "192.0.2.42" });
  await render(false);
  expect(h.getServer).toHaveBeenCalledWith("server-42");
  expect(h.installSession).toHaveBeenCalledWith(undefined, "server-42");
  expect(host.querySelector('input[aria-label="SSH host"]')).toBeNull();
  expect(host.textContent).toContain(baseDictionary.servers.setup.skipTitle);
  expect(h.checkServer).not.toHaveBeenCalled();
  expect(h.startInstall).not.toHaveBeenCalled();
  expect(h.inventory).not.toHaveBeenCalled();
});

it("installs only missing required components when Automatic Setup is selected for a registered VM", async () => {
  window.history.replaceState(null, "", "/servers/new?setup=server-42");
  h.getServer.mockResolvedValue({ id: "server-42", sshHost: "192.0.2.42" });
  h.checkServer.mockResolvedValue({
    ready: false,
    components: [
      { name: "docker", healthy: false },
      { name: "git", healthy: true },
      { name: "redis", healthy: false, optional: true },
    ],
  });
  await render(false);
  const automatic = [...host.querySelectorAll("button")].find(button =>
    button.textContent?.includes(baseDictionary.servers.setup.autoTitle),
  )!;
  await act(async () => automatic.click());
  expect(h.checkServer).toHaveBeenCalledExactlyOnceWith("server-42");
  expect(h.startInstall).toHaveBeenCalledExactlyOnceWith("server-42", ["docker"]);
});

it("leaves setup if the requested server is unavailable in the workspace", async () => {
  window.history.replaceState(null, "", "/servers/new?setup=missing");
  h.getServer.mockResolvedValue(null);
  await render(false);
  expect(h.replace).toHaveBeenCalledWith("/servers");
  expect(h.inventory).not.toHaveBeenCalled();
});

it("returns to the selected integration from its SSH server setup", async () => {
  window.history.replaceState(null, "", "/servers/new?provider=hetzner-cloud&from=integrations#server-connection");
  await render(true);
  expect(host.querySelector("h1")?.textContent).toBe("Hetzner Cloud");
  expect(host.querySelector('#server-connection a')?.getAttribute("href")).toBe("/settings?tab=connections&provider=hetzner-cloud");
  expect(host.querySelector('input[aria-label="SSH host"]')).not.toBeNull();
});

it("returns SSH shortcuts to Add Server and preserves the SSH form between choices", async () => {
  await render(false);
  const input = host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')!;
  input.value = "192.0.2.8";
  for (const [id, name] of [["digitalocean", "DigitalOcean"], ["ovh", "OVHcloud"]]) {
    window.history.pushState(null, "", `/servers/new?provider=${id}`);
    await render(false);
    expect(host.querySelector("h1")?.textContent).toBe(name);
    expect(host.querySelector('a[aria-current="page"]')?.textContent).toBe(name);
    expect(host.querySelector('#server-connection a')?.getAttribute("href")).toBe("/servers/new");
    expect(host.querySelector('input[aria-label="SSH host"]')).toBe(input);
    expect(input.value).toBe("192.0.2.8");
  }
  window.history.replaceState(null, "", "/servers/new");
  await render(false);
  expect(host.querySelector('#server-connection a')?.getAttribute("href")).toBe("/servers");
});

it("keeps checkout provider, region and connection method available in the embedded server picker", async () => {
  h.providers.mockResolvedValue({ data: [{ id: "oblien", authorization: { available: true } }] });
  h.purchaseProviders.mockResolvedValue([
    { id: "another", label: "Another provider", regions: [{ id: "south", label: "South" }] },
    { id: "oblien", label: "Oblien", regions: [{ id: "west", label: "West" }] },
    { id: "unavailable", label: "Unavailable provider", regions: [] },
  ]);
  const c = baseDictionary.servers.providerPicker;
  await render(false, <ServerProviderPicker onConnected={vi.fn()} />);
  function select(label: string) {
    const input = [...host.querySelectorAll("label")].find(row => row.textContent?.startsWith(label))?.querySelector("input");
    expect(input).toBeDefined();
    return act(async () => input!.click());
  }
  const region = () => host.querySelector('button[aria-label="Region"]');
  expect(region()?.textContent).toContain("West");
  expect(host.textContent).not.toContain("Unavailable provider");
  const provider = host.querySelector<HTMLButtonElement>(`button[aria-label="${c.switchProvider}"]`)!;
  expect(provider.textContent).toContain(c.recommended);
  expect(host.textContent).toContain(c.includedManagement);
  await act(async () => provider.click());
  const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  expect(options.map(option => option.textContent)).toEqual(["Another provider", "Oblien" + c.recommended]);
  expect(options[1]?.getAttribute("aria-selected")).toBe("true");
  await act(async () => options[0]!.click());
  expect(provider.textContent).toContain("Another provider");
  expect(host.textContent).not.toContain(c.includedManagement);
  expect(region()?.textContent).toContain("South");
  await select(c.connect);
  expect(region()).toBeNull();
  expect(host.textContent).toContain(c.choose);
  await select(c.buy);
  expect(region()?.textContent).toContain("South");

});

it("limits the provider workspace to its own checkout and offers the same SSH fallback when unavailable", async () => {
  h.purchaseProviders.mockResolvedValue([{ id: "other", label: "Other provider", regions: [{ id: "west", label: "West" }] }]);
  await render(false, <ComputeDestinations initialProvider="oblien" fromServers />);
  expect(host.querySelector("header a")?.getAttribute("href")).toBe("/servers/new");
  expect(host.textContent).toContain(baseDictionary.servers.providerPicker.oblienSsh);
  expect(host.textContent).not.toContain("Other provider");
  expect(h.attach).not.toHaveBeenCalled();
});

it("re-resolves a selected cloud VM with the scoped account before opening the normal SSH form", async () => {
  window.history.replaceState(null, "", "/servers/new?provider=aws&credentialId=account&region=eu-west-1&machineId=i-abc");
  h.inventory.mockResolvedValue({ machines: [{ id: "i-abc", name: "Production", region: "eu-west-1", sshHost: "192.0.2.42" }] });
  await render(false);
  expect(h.inventory).toHaveBeenCalledWith({ provider: "aws", credentialId: "account", region: "eu-west-1", machineId: "i-abc" });
  expect(host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')?.value).toBe("192.0.2.42");
  expect(host.querySelector("#server-connection a")?.getAttribute("href")).toBe("/providers/aws/compute?credentialId=account&region=eu-west-1&intent=connect&from=servers");
  h.inventory.mockResolvedValue({ machines: [] });
  await act(async () => setActiveOrganizationId("another-workspace"));
  expect(host.querySelector('input[aria-label="SSH host"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(baseDictionary.servers.compute.inventory.unavailable);
});
