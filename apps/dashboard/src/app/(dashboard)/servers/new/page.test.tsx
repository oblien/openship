// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { PlatformProvider } from "@/context/PlatformContext";
import { baseDictionary } from "@/i18n";
import { setActiveOrganizationId } from "@/lib/api/client";
import AddServerPage from "./page";

const h = vi.hoisted(() => ({
  push: vi.fn(),
  providers: vi.fn(),
  purchaseProviders: vi.fn(),
  installSession: vi.fn(),
  getServer: vi.fn(),
  openManaged: vi.fn(),
}));
vi.mock("@/lib/api/credentials", () => ({ credentialsApi: {
  providers: h.providers, list: async () => ({ data: [] }),
} }));
vi.mock("@/lib/api/system", () => ({ systemApi: { serverPurchaseProviders: h.purchaseProviders } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/lib/api", () => ({
  systemApi: { getInstallSession: h.installSession, getServerById: h.getServer },
  getApiErrorMessage: (error: Error) => error.message,
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/hooks/useSetupStream", () => ({ useSetupStream: () => ({ disconnect: vi.fn() }) }));
vi.mock("@/components/servers/server-form", () => ({
  ServerForm: ({ server }: { server?: { sshHost: string } }) =>
    <label>Connected server form<input aria-label="SSH host" defaultValue={server?.sshHost ?? ""} /></label>,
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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setActiveOrganizationId(null);
  h.installSession.mockResolvedValue(null);
  h.providers.mockResolvedValue({ data: [] });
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
async function render(selfHosted: boolean) {
  await act(async () =>
    root.render(
      <I18nProvider>
        <PlatformProvider selfHosted={selfHosted}>
          <AddServerPage />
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

it("keeps a single SSH form editable while switching provider, region and connection method", async () => {
  h.providers.mockResolvedValue({ data: [{ id: "oblien", authorization: { available: true } }] });
  h.purchaseProviders.mockResolvedValue([
    { id: "another", label: "Another provider", regions: [{ id: "south", label: "South" }] },
    { id: "oblien", label: "Oblien", regions: [{ id: "west", label: "West" }] },
    { id: "unavailable", label: "Unavailable provider", regions: [] },
  ]);
  const c = baseDictionary.servers.providerPicker;
  await render(false);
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
  const ssh = host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')!;
  expect(ssh.closest("aside")).toBeNull();
  expect(region()?.closest("aside")).toBeTruthy();
  ssh.value = "192.0.2.8";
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
  expect(host.querySelectorAll('input[aria-label="SSH host"]')).toHaveLength(1);
  expect(host.querySelector('input[aria-label="SSH host"]')).toBe(ssh);
  expect(ssh.closest("[hidden]")).toBeNull();
  expect(ssh.value).toBe("192.0.2.8");
});

it("lets the user fill in SSH while provider discovery is pending or fails", async () => {
  let reject!: (error: Error) => void;
  h.purchaseProviders.mockReturnValue(new Promise((_, failed) => { reject = failed; }));
  await render(false);
  const ssh = host.querySelector<HTMLInputElement>('input[aria-label="SSH host"]')!;
  ssh.value = "192.0.2.7";
  await act(async () => reject(new Error("Catalog is unavailable")));
  expect(host.textContent).toContain(baseDictionary.servers.providerPicker.catalogError);
  expect(host.querySelector('input[aria-label="SSH host"]')).toBe(ssh);
  expect(ssh.value).toBe("192.0.2.7");
});
