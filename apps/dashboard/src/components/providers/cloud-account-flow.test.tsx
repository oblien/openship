// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputeDestinationSummary, ProviderBillingReport, ProviderResource } from "@repo/contracts";
import { baseDictionary } from "@/i18n";
import { I18nProvider } from "@/components/i18n-provider";
import { CloudflareAccountPicker } from "@/components/credentials/CloudflareAccountPicker";
import { ProviderWorkspace } from "./ProviderWorkspace";
import { getCredentialProvider } from "@repo/core";
import ProviderBillingPage from "@/app/(dashboard)/billing/providers/page";

const h = vi.hoisted(() => ({
  account: "account-alpha",
  org: "org-1",
  resource: "",
  view: "",
  inventory: vi.fn(),
  cloudflareInventory: vi.fn(),
  update: vi.fn(),
  attached: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  list: vi.fn(),
  history: vi.fn(),
  machine: vi.fn(),
  sizes: vi.fn(),
  power: vi.fn(),
  toast: vi.fn(),
  change: vi.fn(),
  billing: vi.fn(),
  importReport: vi.fn(),
}));
vi.mock("@/components/toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
  useSearchParams: () =>
    new URLSearchParams({
      account: h.account,
      resource: h.resource,
      view: h.view,
      ...(h.resource && { action: "delete" }),
    }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "user" }, session: { activeOrganizationId: h.org } } }),
}));
vi.mock("@/components/billing/useManagementPlanPrompt", () => ({
  useManagementPlanPrompt: () => ({ dialog: null }),
}));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: {
    list: h.list,
    cloudflareInventory: h.cloudflareInventory,
    update: h.update,
    providers: async () => ({
      data: ["aws-compute", "azure-compute", "cloudflare", "digitalocean", "oblien"]
        .map(getCredentialProvider)
        .filter(Boolean),
    }),
  },
}));
vi.mock("@/lib/api/compute-destinations", () => ({
  listComputeDestinations: h.history,
  getComputeMachine: h.machine,
  listComputeSizes: h.sizes,
  connectedVmPower: h.power,
  listProviderAttachments: h.attached,
  listProviderResources: h.inventory,
  changeComputeDestination: h.change,
}));
vi.mock("@/lib/api/billing", () => ({
  billingApi: { listProviderBilling: h.billing, importProviderBilling: h.importReport },
}));

const copy = baseDictionary.billing.providerReports;
const accountId = "account-alpha";
const resource: ComputeDestinationSummary = {
  id: "vm-id",
  name: "Web",
  credentialId: accountId,
  provider: "aws",
  region: "us-east-1",
  state: "ready",
  size: "t3.small",
  ports: [],
  diskGiB: 30,
  revision: 1,
  canPublish: false,
  error: null,
  serverId: "server-1",
  domains: [],
  url: null,
};
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const render = async (node: ReactNode) =>
  act(async () => root.render(<I18nProvider>{node}</I18nProvider>));
function panel(account: string | null, resourceId: string | null = null, provider = "aws") {
  h.account = account ?? "";
  h.resource = resourceId ?? "";
  return <ProviderWorkspace provider={provider} />;
}
function button(label: string) {
  const b = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label,
  );
  expect(b, label).toBeDefined();
  return b!;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  h.cloudflareInventory.mockResolvedValue({ data: { items: [] } });
  h.org = "org-1";
  h.view = "";
  h.account = accountId;
  h.resource = "";
  h.inventory.mockResolvedValue([
    { kind: "compute", ...resource },
    { kind: "server", id: "server-2", name: "Existing", provider: "aws", credentialId: accountId },
  ]);
  h.attached.mockResolvedValue([
    { id: "server-2", name: "Existing", provider: "aws", credentialId: accountId },
  ]);
  h.list.mockResolvedValue({
    data: [
      {
        id: accountId,
        name: "Production",
        provider: "aws-compute",
        status: "active",
        lastVerifiedAt: "2026-11-01",
        publicFields: { readBilling: "on" },
      },
    ],
  });
  h.history.mockResolvedValue([
    resource,
    { ...resource, id: "history", name: "Previous VM", state: "deleted", serverId: null },
  ]);
  h.machine.mockResolvedValue({ machine: { id: "i-live", size: "m7i.large", state: "stopped" } });
  h.billing.mockResolvedValue({ data: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps pending directory and inventory reads distinct from empty and failed reads", async () => {
  let resolveAccounts!: (value: unknown) => void;
  let rejectInventory!: (reason: Error) => void;
  h.list.mockReturnValue(
    new Promise((resolve) => {
      resolveAccounts = resolve;
    }),
  );
  h.inventory.mockReturnValue(
    new Promise((_, reject) => {
      rejectInventory = reject;
    }),
  );
  h.attached.mockResolvedValue([]);
  h.account = "";
  const loading = () => host.querySelector('[role="status"][aria-busy="true"]');
  await render(<ProviderWorkspace />);
  expect(loading()?.getAttribute("aria-label")).toBe(baseDictionary.settings.common.loading);
  expect(host.querySelector("aside")).toBeTruthy();
  expect(host.textContent).not.toContain(baseDictionary.settings.common.loading);
  expect(host.querySelector('a[href="/providers/aws"]')).toBeNull();

  await act(async () =>
    resolveAccounts({
      data: [{ id: accountId, name: "Production", provider: "aws-compute", status: "active" }],
    }),
  );
  expect(host.querySelector('a[href="/providers/aws"]')).toBeTruthy();
  expect(loading()).toBeNull();
  await render(panel(null));
  expect(loading()).toBeTruthy();
  expect(host.textContent).toContain("Production");
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.emptyResources);
  expect(host.textContent).not.toContain(baseDictionary.settings.common.loading);
  await act(async () => rejectInventory(new Error("Inventory unavailable")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Inventory unavailable");
  expect(loading()).toBeNull();
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.emptyResources);
  let finishRetry!: (rows: ProviderResource[]) => void;
  h.inventory.mockReturnValue(
    new Promise<ProviderResource[]>((resolve) => {
      finishRetry = resolve;
    }),
  );
  await act(async () => button(baseDictionary.servers.networks.retry).click());
  expect(loading()).toBeTruthy();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.emptyResources);
  await act(async () => finishRetry([]));
  expect(host.textContent).toContain(baseDictionary.servers.accountInventory.emptyResources);
});

it.each([["static", "S3 + CloudFront"], ["compose", "ECS Fargate"]] as const)("uses the same %s inventory for the project link, per-account count and provider total", async (hosting, label) => {
  const site = { kind: "project", provider: "aws", hosting, region: "us-east-1",
    id: "project-live", name: "Landing", credentialId: accountId } as const;
  h.inventory.mockResolvedValue([site]);
  await render(panel(null));
  expect(host.querySelector('a[href="/projects/project-live"]')?.textContent).toContain("Landing");
  expect(host.querySelector('a[href="/projects/project-live"]')?.textContent).toContain(label);
  expect(host.querySelector("aside")?.textContent).toContain("Resources1");
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.emptyResources);
  h.view = "accounts";
  await render(panel(null));
  expect(host.querySelector('a[href="/providers/aws?account=account-alpha"]')?.textContent).toContain("Resources · 1");
  expect(host.querySelector("aside")?.textContent).toContain("Resources1");
});

it("resolves the provider billing controls and report placeholders independently", async () => {
  let resolveAccounts!: (value: unknown) => void;
  let resolveReports!: (value: unknown) => void;
  h.list.mockReturnValue(
    new Promise((resolve) => {
      resolveAccounts = resolve;
    }),
  );
  h.billing.mockReturnValue(
    new Promise((resolve) => {
      resolveReports = resolve;
    }),
  );
  await render(<ProviderBillingPage />);
  expect(host.querySelectorAll('[role="status"][aria-busy="true"]')).toHaveLength(2);
  expect(host.textContent).not.toContain(copy.empty);
  await act(async () => resolveAccounts({ data: [] }));
  expect(host.querySelectorAll('[role="status"][aria-busy="true"]')).toHaveLength(1);
  expect(host.textContent).toContain(copy.connect);
  await act(async () => resolveReports({ data: [] }));
  expect(host.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
  expect(host.textContent).toContain(copy.empty);
});

it("opens each account resource through its owner and confirms VM deletion by name", async () => {
  await render(panel(null));
  expect(h.inventory).toHaveBeenCalledExactlyOnceWith({provider: "aws", credentialId: accountId});
  expect(h.history).not.toHaveBeenCalled();
  expect(h.attached).not.toHaveBeenCalled();
  const summary = host.querySelector("aside")!;
  expect(host.querySelector('a[href="/providers"]')).toBeNull();
  expect(host.textContent).toContain("Production");
  expect(summary.textContent).not.toContain("Production");
  expect(summary.textContent).toContain("Resources2");
  expect(
    Array.from(host.querySelectorAll("dt")).find(
      (row) => row.textContent === "AWS administrator access",
    )?.nextElementSibling?.textContent,
  ).toBe("Unknown");
  expect(
    host.querySelector('a[href="/providers/aws?account=account-alpha&resource=vm-id"]'),
  ).toBeTruthy();
  expect(host.querySelector('a[href="/providers/aws?account=account-alpha"]')).toBeNull();
  expect(host.querySelector('a[href="/providers/aws?view=accounts"]')).toBeTruthy();
  expect(summary.querySelector('a[href="/billing/providers?account=account-alpha"]')).toBeTruthy();
  await render(panel(accountId));
  expect(h.inventory).toHaveBeenLastCalledWith({ provider: "aws", credentialId: accountId });
  expect(host.querySelector('a[href="/servers/server-2"]')?.textContent).toContain("Existing");
  expect(host.textContent).not.toContain("Previous VM");
  const create = Array.from(host.querySelectorAll("a")).find((a) =>
    a.textContent?.includes("Add Server"),
  );
  expect(create?.getAttribute("href")).toBe(
    "/providers/aws/compute?credentialId=account-alpha&from=account",
  );
  await render(panel(accountId, resource.id));
  expect(host.querySelector("aside")?.textContent).toContain("m7i.large");
  expect(host.querySelector("aside")?.textContent).toContain("stopped");
  const label = "Delete VM from Amazon Web Services";
  expect(button(label).disabled).toBe(true);
  expect(h.change).not.toHaveBeenCalled();
  const input = document.querySelector<HTMLInputElement>('[role="alertdialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      resource.name,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  h.change.mockResolvedValue({ ...resource, state: "deleting" });
  h.history.mockResolvedValue([
    { ...resource, revision: 2, state: "deleting", deleting: true, serverId: null },
  ]);
  await act(async () => button(label).click());
  expect(h.change).toHaveBeenCalledExactlyOnceWith("removeComputeDestination", {
    destinationId: resource.id,
    revision: 1,
  });
  expect(host.querySelector("section h2")?.textContent).toBe("Deleting Web");
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain(
    "Confirm removal with Amazon Web Services",
  );
  expect(host.querySelector("footer a")?.getAttribute("href")).toBe(
    "/providers/aws?account=account-alpha",
  );
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();
});

it("returns to the account and confirms deletion once the provider receipt arrives", async () => {
  vi.useFakeTimers();
  try {
    const deleting = {
      ...resource,
      state: "deleting",
      deleting: true,
      serverId: null,
      revision: 2,
    };
    h.history
      .mockResolvedValueOnce([deleting])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...deleting, name: resource.id, state: "deleted" }]);
    await render(panel(accountId, resource.id));
    expect(h.toast).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(h.history).toHaveBeenLastCalledWith({
      provider: "aws",
      credentialId: accountId,
      history: "include",
    });
    expect(h.toast).toHaveBeenCalledExactlyOnceWith("success", "Web was deleted.");
    expect(h.replace).toHaveBeenCalledWith("/providers/aws?account=account-alpha");
    expect(h.machine).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an unconfirmed deletion actionable without offering a second delete", async () => {
  h.history.mockResolvedValue([
    {
      ...resource,
      state: "failed",
      deleting: true,
      serverId: null,
      revision: 4,
      error: "Cloud account permission denied.",
    },
  ]);
  await render(panel(accountId, resource.id));
  expect(host.querySelector("section h2")?.textContent).toBe("Couldn’t delete Web");
  expect(host.textContent?.match(/Cloud account permission denied/g)).toHaveLength(1);
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  expect(host.querySelector('[aria-current="step"]')).toBeNull();
  h.change.mockRejectedValueOnce(new Error("Try again later"));
  await act(async () => button(baseDictionary.servers.networks.managed.retryCleanup).click());
  expect(h.change).toHaveBeenCalledExactlyOnceWith("retryComputeDestination", {
    destinationId: resource.id,
    revision: 4,
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Try again later");
  expect(h.toast).not.toHaveBeenCalled();
  h.change.mockResolvedValueOnce({ ...resource, state: "deleting", deleting: true });
  h.history.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...resource, state: "deleted" }]);
  await act(async () => button(baseDictionary.servers.networks.managed.retryCleanup).click());
  expect(h.toast).toHaveBeenCalledExactlyOnceWith("success", "Web was deleted.");
  expect(h.replace).toHaveBeenCalledWith("/providers/aws?account=account-alpha");
});

it("does not announce success from an absent resource or another resource’s deletion receipt", async () => {
  vi.useFakeTimers();
  try {
    h.history
      .mockResolvedValueOnce([{ ...resource, state: "deleting", deleting: true }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...resource, id: "other", state: "deleted" }]);
    await render(panel(accountId, resource.id));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(h.replace).toHaveBeenCalledWith("/providers/aws?account=account-alpha");
    expect(h.toast).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("uses the same deletion flow for a Worker without VM fields or machine requests", async () => {
  h.list.mockResolvedValue({
    data: [{ id: accountId, name: "Workers", provider: "cloudflare", publicFields: { manageWorkers: "on", manageDns: "off" }, status: "active" }],
  });
  h.history.mockResolvedValue([
    { ...resource, provider: "cloudflare", state: "deleting", deleting: true, serverId: null },
  ]);
  await render(panel(accountId, resource.id, "cloudflare"));
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain("Cloudflare");
  expect(host.querySelector("aside")?.textContent).not.toContain("Machine size");
  expect(host.querySelector("footer a")?.getAttribute("href")).toBe(
    "/providers/cloudflare?account=account-alpha",
  );
  expect(h.machine).not.toHaveBeenCalled();
});

it("shows the authorized Oblien VM once, with only its granted actions and an owner console link", async () => {
  h.attached.mockResolvedValue([]);
  h.list.mockResolvedValue({data:[{id:accountId, provider:"oblien", name:"Production", status:"active", publicFields:{authorization:"oauth", vmId:"vm-a",vmName:"Build VM"}}]});
  h.inventory.mockResolvedValue([{kind:"authorized-vm",provider:"oblien",id:"vm-a",name:"Build VM",credentialId:accountId}]);
  h.power.mockResolvedValue({state:"running", actions:[]});
  await render(panel(accountId, null, "oblien"));
  expect(h.power).toHaveBeenCalledWith("getConnectedVmPower",{credentialId:accountId, vmId:"vm-a"});
  expect(host.querySelector('header a[href="/providers/oblien/compute?intent=create"]')?.textContent)
    .toBe(baseDictionary.servers.compute.inventory.create);
  expect(host.querySelector('aside a[href*="credentialId="]')?.textContent)
    .toBe(baseDictionary.servers.providerPicker.connect);
  expect(host.querySelector("aside")?.textContent).toContain("Resources1");
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.emptyResources);
  expect(host.querySelector('a[href="https://oblien.com/dashboard/vms/vm-a"]')).toBeTruthy();
  expect(host.textContent).not.toContain(baseDictionary.servers.compute.power.stop);
  h.power.mockResolvedValue({state:"running", actions:["stop"]});
  const refresh = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
  await act(async () => refresh.click());
  await act(async () => button(baseDictionary.servers.compute.power.stop).click());
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Build VM");
  await act(async () => button(baseDictionary.servers.networks.cancel).click());
  expect(h.power.mock.calls.every(([operation]) => operation === "getConnectedVmPower")).toBe(true);
});

it("opens a VM already attached to this account directly from provider services", async () => {
  h.list.mockResolvedValue({ data: [{
    id: accountId, provider: "oblien", name: "Production", status: "active",
    publicFields: { authorization: "oauth", vmId: "vm-a", vmName: "Build VM" },
  }] });
  h.inventory.mockResolvedValue([
    { kind: "server", provider: "oblien", id: "server-1", name: "Build VM", credentialId: accountId },
  ]);
  h.power.mockResolvedValue({ state: "running", actions: [] });
  await render(panel(accountId, null, "oblien"));
  expect(host.querySelector('aside a[href="/servers/server-1"]')?.textContent)
    .toBe(baseDictionary.servers.compute.open);
  expect(host.querySelector('aside a[href*="credentialId="]')).toBeNull();
});

it("confirms a stop before submitting the bound revision and opens the regional size catalog for settings", async () => {
  h.machine.mockResolvedValue({machine: {id: "i-live", size: "m7i.large", state: "running"}});
  h.sizes.mockResolvedValue([{id: "m7i.large", vcpus: 2, memoryGiB: 8}, {id:"m7i.xlarge", vcpus:4, memoryGiB:16}]);
  await render(panel(accountId, resource.id));
  await act(async () => button(baseDictionary.servers.networks.cancel).click());
  await act(async () => button(baseDictionary.dashboard.nav.settings).click());
  expect(h.sizes).toHaveBeenCalledWith({provider:"aws", region:resource.region, credentialId:accountId});
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("m7i.xlarge");
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label]')!.click());
  const label = baseDictionary.servers.compute.power.stop;
  await act(async () => button(label).click());
  const confirm = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(b => b.textContent === label)!;
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(baseDictionary.servers.compute.power.stopHint);
  expect(h.change).not.toHaveBeenCalled();
  h.change.mockRejectedValueOnce(new Error("Account permission denied"));
  await act(async () => confirm().click());
  expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain("Account permission denied");
  h.change.mockResolvedValueOnce({...resource, state:"stopping"});
  await act(async () => confirm().click());
  expect(h.change).toHaveBeenLastCalledWith("setComputePower", {destinationId:resource.id, revision:resource.revision, power:"stop"});
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("opens the provider directory without querying servers or compute, and keeps Worker accounts independent of VM availability", async () => {
  h.account = "";
  h.attached.mockRejectedValue(new Error("Server inventory unavailable"));
  await render(<ProviderWorkspace />);
  expect(host.querySelector('a[href="/providers/aws"]')).toBeTruthy();
  expect(host.querySelector('a[href="/providers/cloudflare"]')?.textContent).toContain(
    "Cloudflare",
  );
  expect(host.querySelector('a[href="/providers/digitalocean"]')).toBeTruthy();
  expect(host.querySelector('a[href="/providers/scaleway"]')).toBeNull();
  expect(h.attached).not.toHaveBeenCalled();
  expect(h.history).not.toHaveBeenCalled();
  await render(panel(null, null, "cloudflare"));
  expect(
    host.querySelector(
      'a[href="/settings?tab=connections&provider=cloudflare&view=add&from=providers"]',
    ),
  ).toBeTruthy();
  expect(host.textContent).not.toContain("Server inventory unavailable");
  expect(h.attached).not.toHaveBeenCalled();
  await render(panel(accountId, resource.id, "cloudflare"));
  expect(host.textContent).toContain(baseDictionary.servers.compute.provision.missing);
  expect(host.querySelector("form")).toBeNull();
  expect(h.change).not.toHaveBeenCalled();
});

it("shows per-provider account counts and a workspace summary without listing individual accounts", async () => {
  h.account = "";
  h.list.mockResolvedValue({
    data: [
      { id: "aws-prod", provider: "aws-compute", name: "Production" },
      { id: "edge-dns", provider: "cloudflare", name: "Domains" },
      { id: "edge-worker", provider: "cloudflare", publicFields: { manageWorkers: "on", manageDns: "off" }, name: "Edge apps", status: "invalid" },
      { id: "registry", provider: "docker-registry", name: "Registry token", status: "invalid" },
    ],
  });
  await render(<ProviderWorkspace />);

  const sidebar = () => host.querySelector("aside")!;
  const cards = host.querySelector("section")!;
  const metrics = () =>
    Object.fromEntries(
      Array.from(sidebar().querySelectorAll("dt"), (term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
    );
  const countLabel = baseDictionary.settings.credentials.cloudAccounts;
  const invalidLabel = baseDictionary.settings.credentials.badgeInvalid;
  expect(metrics()).toEqual({
    [baseDictionary.dashboard.nav.providers]: String(cards.querySelectorAll("li").length),
    [countLabel]: "3",
    [invalidLabel]: "1",
  });
  expect(sidebar().querySelector('a[href*="account="]')).toBeNull();
  for (const name of ["Production", "Domains", "Edge apps", "Registry token"])
    expect(sidebar().textContent).not.toContain(name);
  const countFor = (provider: string) =>
    host
      .querySelector(`section a[href="/providers/${provider}"]`)
      ?.closest("li")
      ?.querySelector(`[title="${countLabel}"]`)
      ?.textContent?.trim();
  expect(countFor("aws")).toBe(countLabel + " 1");
  expect(countFor("cloudflare")).toBe(countLabel + " 2");
  expect(countFor("ovh")).toBeUndefined();
  expect(cards.querySelectorAll('a[href="/providers/cloudflare"]')).toHaveLength(1);
  for (const [provider, labels] of Object.entries({
    cloudflare: ["DNS", "Workers Static Assets", "Cloudflare Workers", "Cloudflare R2 · Backups"],
    aws: ["Servers (EC2)", "DNS", "S3 + CloudFront", "AWS Lambda", "ECS Fargate", "Amazon S3 · Backups"],
    digitalocean: ["DNS", "Servers"],
    ovh: ["Servers"],
  })) {
    const link = cards.querySelector(`a[href="/providers/${provider}"]`)!;
    const card = link.closest("li")!;
    const count = card.querySelector("button")!;
    expect(link.contains(count)).toBe(false);
    expect(count.textContent).toContain(labels.length === 1 ? "1 service" : labels.length + " services");
    for (const label of labels) expect(card.textContent).not.toContain(label);
    await act(async () => count.click());
    const tooltip = card.querySelector('[role="tooltip"]')!;
    expect(count.getAttribute("aria-describedby")).toBe(tooltip.id);
    for (const label of labels) expect(tooltip.textContent).toContain(label);
    expect(tooltip.querySelector("a, button, [role=menuitem]")).toBeNull();
    await act(async () => count.click());
  }
  expect(cards.querySelector('a[href="/providers/ovh"]')?.closest("li")?.textContent).toContain("SSH Connection");

  h.org = "org-2";
  h.list.mockResolvedValue({ data: [] });
  await render(<ProviderWorkspace />);
  expect(metrics()[countLabel]).toBe("0");
  expect(metrics()[invalidLabel]).toBe("0");
  expect(countFor("aws")).toBeUndefined();
  expect(
    sidebar().querySelector('a[href="/settings?tab=connections#cloud-accounts"]'),
  ).toBeTruthy();
  expect(h.history).not.toHaveBeenCalled();
  expect(h.attached).not.toHaveBeenCalled();
  expect(h.billing).not.toHaveBeenCalled();
});

it("keeps service hints open while moving from the count to the text, then dismisses on exit", async () => {
  h.account = "";
  await render(<ProviderWorkspace />);
  const link = host.querySelector('a[href="/providers/aws"]')!;
  const count = link.closest("li")!.querySelector("button")!;
  const tooltip = () => host.querySelector('[role="tooltip"]');
  const pointer = (element: Element, event: string, relatedTarget: Element | null = null) =>
    act(async () => {
      element.dispatchEvent(new PointerEvent(event, { bubbles: true, pointerType: "mouse", relatedTarget }));
    });
  await pointer(link, "pointerover");
  expect(tooltip()).toBeNull();
  await pointer(count, "pointerover");
  expect(tooltip()?.textContent).toContain("AWS Lambda");
  await pointer(count, "pointerout", tooltip());
  expect(tooltip()?.textContent).toContain("Amazon S3");
  await pointer(tooltip()!, "pointerout");
  expect(tooltip()).toBeNull();
});

it("pins a service hint on press and dismisses it on another hint, Escape or outside press", async () => {
  h.account = "";
  await render(<ProviderWorkspace />);
  const trigger = (provider: string) =>
    host.querySelector(`a[href="/providers/${provider}"]`)!.closest("li")!.querySelector("button")!;
  const aws = trigger("aws");
  const cloudflare = trigger("cloudflare");
  const open = () => host.querySelectorAll('[role="tooltip"]');
  await act(async () => {
    aws.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "touch" }));
  });
  expect(open()).toHaveLength(0);
  await act(async () => aws.click());
  await act(async () => {
    aws.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
  });
  expect(aws.getAttribute("aria-expanded")).toBe("true");
  await act(async () => cloudflare.click());
  expect(open()).toHaveLength(1);
  expect(open()[0]?.textContent).toContain("Cloudflare Workers");
  expect(aws.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(open()).toHaveLength(0);
  await act(async () => aws.click());
  await act(async () => {
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  });
  expect(open()).toHaveLength(0);
});

it("binds only the account chosen from the pending Cloudflare grant", async () => {
  const team = { id: "a".repeat(32), name: "Test team" };
  const other = { id: "b".repeat(32), name: "Other" };
  h.cloudflareInventory.mockResolvedValue({ data: { items: [other, team] } });
  const onSaved = vi.fn();
  h.update.mockResolvedValue({ data: { id: "pending", publicFields: { accountId: team.id } } });
  await render(<CloudflareAccountPicker credentialId="pending" onSaved={onSaved} />);
  expect(h.cloudflareInventory).toHaveBeenCalledExactlyOnceWith("pending", { kind: "Account" });
  expect(h.update).not.toHaveBeenCalled();
  await act(async () => button(team.name + team.id).click());
  expect(h.update).toHaveBeenCalledExactlyOnceWith("pending", { values: { accountId: team.id } });
  expect(onSaved).toHaveBeenCalledWith({ id: "pending", publicFields: { accountId: team.id } });
});

it("discovers read-only Cloudflare resources independently and refreshes without deploy access", async () => {
  h.list.mockResolvedValue({
    data: [
      {
        id: "view",
        provider: "cloudflare",
        name: "Read account",
        status: "active",
        publicFields: {
          authorization: "oauth",
          workerAccess: "read",
          accountId: "a".repeat(32),
          accountName: "My team",
        },
      },
    ],
  });
  h.cloudflareInventory.mockImplementation(async (_id, { kind }) => {
    if (kind === "D1") throw new Error("No D1 permission");
    return { data: { items: kind === "Worker" ? [{ id: "id", name: "my-worker" }] : [] } };
  });
  await render(panel("view", null, "cloudflare"));
  expect(h.cloudflareInventory).toHaveBeenCalledTimes(11);
  expect(host.textContent).toContain("My team");
  expect(host.textContent).toContain("my-worker");
  expect(host.textContent).not.toContain(baseDictionary.servers.accountInventory.noInventory);
  expect(host.querySelector('a[href*="/compute?"]')).toBeNull();
  expect(host.textContent).toContain(baseDictionary.deploy.workerPlan.browse);
  await act(async () => button("D1—").click());
  expect(host.textContent).toContain(baseDictionary.deploy.workerPlan.inventoryError);
  expect(h.cloudflareInventory).toHaveBeenCalledTimes(11);
  h.cloudflareInventory.mockResolvedValue({ data: { items: [{ id: "one", name: "my-db" }] } });
  await act(async () => button(baseDictionary.deploy.workerPlan.refresh).click());
  expect(h.cloudflareInventory).toHaveBeenCalledTimes(22);
  expect(host.textContent).toContain("my-db");
});

it("chooses between multiple accounts and exposes only the selected credential's services", async () => {
  h.list.mockResolvedValue({
    data: [
      {
        id: "dns-id",
        name: "DNS",
        provider: "cloudflare",
        publicFields: { email: "dns@example.org", accountId: "dns-team" },
        status: "active",
        lastVerifiedAt: "2026-11-01",
      },
      {
        id: "worker-id",
        name: "App hosting",
        provider: "cloudflare", publicFields: { manageWorkers: "on", manageDns: "off" },
        status: "active",
        lastVerifiedAt: "2026-11-01",
      },
    ],
  });
  h.inventory.mockResolvedValue([{ kind: "compute", ...resource, provider: "cloudflare", credentialId: "worker-id" }]);
  await render(panel(null, null, "cloudflare"));
  for (const id of ["dns-id", "worker-id"])
    expect(host.querySelector(`a[href="/providers/cloudflare?account=${id}"]`)).toBeTruthy();
  expect(host.querySelector('a[href$="account=dns-id"]')?.textContent).toContain("dns@example.org");
  expect(host.querySelector('a[href$="account=worker-id"]')?.textContent).not.toContain("dns@example.org");
  expect(host.querySelector('a[href*="/compute?"]')).toBeNull();
  expect(h.inventory).toHaveBeenCalledExactlyOnceWith({
    provider: "cloudflare",
    credentialId: undefined,
  });
  expect(h.attached).not.toHaveBeenCalled();

  await render(panel("dns-id", null, "cloudflare"));
  expect(h.cloudflareInventory).not.toHaveBeenCalled();
  expect(host.textContent).toContain("dns@example.org");
  expect(host.textContent).toContain("dns-team");
  expect(host.querySelector("aside")?.textContent).toContain("ServicesDNS");
  expect(host.querySelector('a[href="/backups?provider=cloudflare&credentialId=dns-id"]')?.textContent)
    .toContain(baseDictionary.settings.credentials.connect);
  expect(host.querySelector("aside")?.textContent).not.toContain("Workers");
  expect(host.querySelector("details")?.textContent).not.toContain("Workers and static sites");
  expect(host.textContent).toContain(baseDictionary.servers.accountInventory.noInventory);
  expect(host.querySelector('header a[aria-label="Cloud accounts"]')?.getAttribute("href")).toBe(
    "/providers/cloudflare?view=accounts",
  );
  expect(host.querySelector('a[href*="/compute?"]')).toBeNull();
  expect(host.querySelector('a[href^="/billing/providers"]')).toBeNull();
  expect(host.querySelector('a[href*="resource=vm-id"]')).toBeNull();
  expect(h.inventory).toHaveBeenCalledTimes(1);
  expect(h.attached).not.toHaveBeenCalled();

  h.cloudflareInventory.mockResolvedValue({
    data: { items: [{ id: "shop", name: "shop-worker" }] },
  });
  await render(panel("worker-id", null, "cloudflare"));
  expect(h.cloudflareInventory).toHaveBeenCalledWith("worker-id", { kind: "Worker" });
  expect(h.cloudflareInventory).toHaveBeenCalledWith("worker-id", { kind: "Zone" });
  expect(h.cloudflareInventory).toHaveBeenCalledTimes(11);
  expect(host.textContent).toContain("shop-worker");
  expect(host.querySelector("aside")?.textContent).toContain("ServicesWorkers and static sites");
  expect(host.querySelector("aside")?.textContent).not.toContain("DNS");
  expect(h.inventory).toHaveBeenLastCalledWith({
    provider: "cloudflare",
    credentialId: "worker-id",
  });
  expect(
    host.querySelector(
      'a[href="/providers/cloudflare/compute?credentialId=worker-id&from=account"]',
    )?.textContent,
  ).toContain(baseDictionary.servers.accountInventory.workers);
  expect(h.attached).not.toHaveBeenCalled();
});

it.each([
  ["aws", "aws-compute", "eu-west-1"],
  ["cloudflare", "cloudflare", "auto"],
])("links %s backup storage to its account without requiring compute access", async (provider, credential, region) => {
  const credentialId = "backup-account";
  h.list.mockResolvedValue({ data: [{
    id: credentialId, provider: credential, name: "Production", status: "active",
    publicFields: { accountId: "a".repeat(32), manageWorkers: "off", manageDns: "off" },
  }] });
  h.inventory.mockResolvedValue([{
    kind: "backup", id: "bkd_1", name: "Nightly", bucket: "private-bucket", provider, credentialId, region,
  }]);
  await render(panel(credentialId, null, provider));
  expect(h.inventory).toHaveBeenCalledWith({ provider, credentialId });
  expect(host.querySelector(`a[href="/backups?provider=${provider}&credentialId=${credentialId}"]`)).toBeTruthy();
  expect(host.querySelector('a[href="/backups/bkd_1"]')?.textContent).toContain("Nightly");
  expect(host.querySelector('a[href="/backups/bkd_1"]')?.textContent).toContain("private-bucket");
});

it("shows the selected account's recorded permissions, never private or unrelated fields", async () => {
  h.list.mockResolvedValue({
    data: ["prod", "dev"].map((name) => ({
      id: name,
      name,
      provider: "aws-compute",
      status: "active",
      publicFields: {
        administratorAccess: name === "prod" ? "on" : "off",
        readBilling: name === "prod" ? "on" : "off",
        unknown: "private-fixture",
      },
      secretsMasked: { key: "masked-fixture" },
    })),
  });
  for (const name of ["prod", "dev"]) {
    await render(panel(name));
    const permissions = host.querySelector<HTMLDetailsElement>("details")!;
    expect(permissions.open).toBe(false);
    const summary = permissions.querySelector("summary")!;
    if (name === "prod") expect(summary.textContent).toContain("AWS administrator access");
    await act(async () => summary.click());
    expect(permissions.open).toBe(true);
    const fields = Array.from(permissions.querySelectorAll("dt"));
    const permission = (label: string) =>
      fields.find((dt) => dt.textContent === label)?.nextElementSibling?.textContent;
    const permissionIcon = (label: string) =>
      fields
        .find((dt) => dt.textContent === label)
        ?.querySelector("svg")
        ?.getAttribute("data-icon");
    expect(permissionIcon("Servers (EC2)")).toBe("server");
    expect(permissionIcon("DNS (Route 53)")).toBe("globe");
    expect(permissionIcon("Provider billing")).toBe("receipt");
    expect(permission("AWS administrator access")).toBe(name === "prod" ? "Enabled" : "Disabled");
    expect(permission("Provider billing")).toBe(name === "prod" ? "Allow billing imports" : "Off");
    expect(host.textContent).not.toMatch(/private-fixture|masked-fixture/);
    expect(
      host.querySelector(
        `a[href="/settings?tab=connections&provider=aws&from=providers&account=${name}"]`,
      ),
    ).toBeTruthy();
  }
});

it("shows optional DNS on the AWS account that enabled it", async () => {
  h.list.mockResolvedValue({
    data: ["on", "off"].map((grant) => ({
      id: "aws-" + grant,
      provider: "aws-compute",
      name: grant,
      status: "active",
      publicFields: { manageDns: grant },
    })),
  });
  await render(panel("aws-on"));
  expect(host.querySelector("#provider-services-heading + ul")?.textContent).toContain("DNS");
  expect(host.querySelector('#provider-services-heading + ul [data-icon="globe"]')).not.toBeNull();
  await render(panel("aws-off"));
  expect(host.querySelector("aside")?.textContent).toContain("Servers (EC2)");
  expect(host.querySelector("aside")?.textContent).not.toContain("DNS");
});

it("excludes disconnected account history and never substitutes the sole account for an explicit link", async () => {
  h.view = "accounts";
  h.inventory.mockResolvedValue([
    { kind: "compute", ...resource, credentialId: "previous-account", state: "failed" },
    { kind: "server", id: "server-2", name: "Existing", provider: "aws", credentialId: accountId },
  ]);
  await render(panel(null));
  expect(host.querySelector("aside")?.textContent).toContain("Resources1");
  expect(host.querySelector('a[href="/providers/aws?account=previous-account"]')).toBeNull();
  expect(host.querySelector('a[href="/providers/aws?account=account-alpha"]')).toBeTruthy();
  h.view = "";
  h.history.mockClear();
  await render(panel("previous-account"));
  expect(
    host.querySelector('a[href="/providers/aws?account=previous-account&resource=vm-id"]'),
  ).toBeNull();
  expect(host.querySelector('a[href*="/compute?"]')).toBeNull();

  await render(panel("unknown-account"));
  expect(host.textContent).toContain(baseDictionary.servers.accountInventory.unavailable);
  expect(host.querySelector('a[href*="/compute?"]')).toBeNull();
  expect(h.history).not.toHaveBeenCalled();
  expect(h.change).not.toHaveBeenCalled();
});

it("opens a DNS account bookmark using the credential catalog without searching compute history", async () => {
  h.account = "only-dns";
  h.list.mockResolvedValue({
    data: [{ id: h.account, provider: "cloudflare", name: "DNS", status: "active" }],
  });
  await render(<ProviderWorkspace />);
  expect(h.replace).toHaveBeenCalledWith("/providers/cloudflare?account=only-dns");
  expect(h.attached).not.toHaveBeenCalled();
  expect(h.history).not.toHaveBeenCalled();
});

it("resolves a bookmarked account to its provider and preserves the confirmed-delete entry point", async () => {
  h.resource = resource.id;
  await render(<ProviderWorkspace />);
  expect(h.replace).toHaveBeenCalledWith(
    "/providers/aws?account=account-alpha&resource=vm-id&action=delete",
  );
  expect(h.history).not.toHaveBeenCalled();
  expect(h.attached).not.toHaveBeenCalled();
  expect(h.change).not.toHaveBeenCalled();
});

it("imports only on request, updates the report, and never substitutes another account after a workspace switch", async () => {
  const month = new Date().toISOString().slice(0, 7);
  await render(<ProviderBillingPage />);
  expect(h.importReport).not.toHaveBeenCalled();
  expect(host.textContent).toContain(copy.empty);
  const report: ProviderBillingReport = {
    credentialId: accountId,
    accountName: "Production",
    scope: "123456789012",
    provider: "aws",
    month,
    importedAt: new Date().toISOString(),
    charges: [{ amount: "12.50", currency: "USD" }],
    provisional: true,
    invoices: [{ id: "AWS-1", total: { amount: "12.50", currency: "USD" } }],
    invoiceAccess: "available",
  };
  h.importReport.mockResolvedValue({ data: report });
  h.billing.mockResolvedValue({ data: [report] });
  await act(async () => button(copy.import).click());
  expect(h.importReport).toHaveBeenCalledExactlyOnceWith(accountId, month);
  expect(host.textContent).toContain("AWS-1");
  h.org = "org-2";
  h.list.mockResolvedValue({
    data: [
      {
        id: "other-account",
        name: "Other",
        provider: "aws-compute",
        status: "active",
        publicFields: { readBilling: "on" },
      },
    ],
  });
  h.billing.mockResolvedValue({ data: [] });
  await render(<ProviderBillingPage />);
  expect(host.textContent).toContain(baseDictionary.servers.accountInventory.unavailable);
  expect(host.textContent).not.toContain("AWS-1");
  expect(
    Array.from(host.querySelectorAll("button")).some((b) => b.textContent === copy.import),
  ).toBe(false);
  expect(h.importReport).toHaveBeenCalledTimes(1);
});

it("shows an older statement by verified payer and distinguishes denied usage from invoice availability", async () => {
  const scope = "123456789012";
  h.list.mockResolvedValue({data: [{
    id: accountId, name: "Renamed role", provider: "aws-compute", status: "active",
    publicFields: {roleArn: "arn:aws:iam::" + scope + ":role/reader", readBilling: "on"},
  }]});
  const report: ProviderBillingReport = {
    provider: "aws", accountName: "Previous name", scope,
    month: new Date().toISOString().slice(0, 7), importedAt: new Date().toISOString(),
    charges: [], costAccess: "permission", usageAccess: "permission", provisional: false,
    invoiceAccess: "available", invoices: [{ id: "invoice-retained" }],
  };
  h.billing.mockResolvedValue({data: [report]});
  await render(<ProviderBillingPage />);
  expect(host.textContent).toContain("invoice-retained");
  expect(host.textContent).toContain(copy.permission);
  await act(async () => host.querySelector<HTMLButtonElement>("#provider-report-tab-usage")!.click());
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain(copy.checkSettings);
  expect(host.textContent).not.toContain("invoice-retained");
  await act(async () => host.querySelector<HTMLButtonElement>("#provider-report-tab-invoices")!.click());
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("invoice-retained");
  expect(h.importReport).not.toHaveBeenCalled();
});

it("keeps statements of a previous team in saved reports after a DigitalOcean token change", async () => {
  const now = new Date();
  h.list.mockResolvedValue({data:[{
    id: accountId, name: "Team B", provider: "digitalocean", status: "active",
    publicFields: {readBilling: "on"}, updatedAt: now.toISOString(),
  }]});
  const report: ProviderBillingReport = {
    credentialId: accountId, provider: "digitalocean", accountName: "Team A",
    scope: "do:team:" + "a".repeat(32), month: now.toISOString().slice(0, 7),
    importedAt: new Date(now.getTime() - 5000).toISOString(),
    charges: [], provisional: true, invoiceAccess: "available", invoices: [{id: "team-a-invoice"}],
  };
  h.billing.mockResolvedValue({data:[report]});
  await render(<ProviderBillingPage />);
  expect(host.textContent).toContain(copy.archive);
  expect(host.textContent).not.toContain("team-a-invoice");
  const archive = Array.from(host.querySelectorAll("aside button")).find(item => item.textContent?.includes("Team A"));
  await act(async () => (archive as HTMLButtonElement).click());
  expect(host.textContent).toContain("team-a-invoice");
  expect(host.textContent).not.toContain(copy.refresh);
  expect(h.importReport).not.toHaveBeenCalled();
});

it("returns a deleted resource bookmark to its account without contacting the provider", async () => {
  await render(panel(accountId, "history"));
  expect(h.replace).toHaveBeenCalledWith("/providers/aws?account=account-alpha");
  expect(host.querySelector('[role="status"][aria-busy="true"]')).toBeTruthy();
  expect(host.textContent).not.toContain("Previous VM");
  expect(h.machine).not.toHaveBeenCalled();
  expect(h.change).not.toHaveBeenCalled();
});

it("keeps deletion available when live VM details are missing or the read fails", async () => {
  let reject!: (reason: Error) => void;
  h.machine.mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  await render(panel(accountId, resource.id));
  const sidebar = () => host.querySelector("aside")!;
  expect(sidebar().querySelector('[aria-busy="true"]')).toBeTruthy();
  expect(host.querySelectorAll('img[src="/provider-logos/aws.svg"]')).toHaveLength(1);
  expect(host.querySelector("form")).toBeNull();
  await act(async () => reject(new Error("Provider access denied.")));
  expect(sidebar().querySelector('[role="alert"]')?.textContent).toBe("Provider access denied.");
  h.machine.mockResolvedValueOnce({ machine: null });
  await act(async () => button(baseDictionary.servers.networks.retry).click());
  expect(sidebar().textContent).toContain(baseDictionary.servers.compute.inventory.unavailable);
  expect(host.textContent).not.toContain(resource.size);
  await act(async () => button(baseDictionary.servers.networks.cancel).click());
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Actions"]')!.click());
  expect(button("Delete VM from Amazon Web Services").disabled).toBe(false);
  expect(h.change).not.toHaveBeenCalled();
});

it("offers a single account setup link before reading the provider inventory", async () => {
  h.list.mockResolvedValue({ data: [] });
  await render(panel(null));
  expect(host.querySelector("section h2")?.textContent).toBe(
    baseDictionary.servers.accountInventory.noAccounts,
  );
  expect(
    host.querySelectorAll(
      'a[href="/settings?tab=connections&provider=aws&view=add&from=providers"]',
    ),
  ).toHaveLength(1);
  expect(h.history).not.toHaveBeenCalled();
  expect(h.attached).not.toHaveBeenCalled();
});

it("opens VM setup directly from the first Oblien provider visit", async () => {
  h.list.mockResolvedValue({ data: [] });
  await render(panel(null, null, "oblien"));
  const link = host.querySelector('a[href="/providers/oblien/compute"]');
  expect(link?.textContent).toBe(baseDictionary.servers.setup.addServer);
  expect(host.querySelector('a[href*="view=add"]')).toBeNull();
});

it.each([
  ["aws", "aws-compute"],
  ["azure", "azure-compute"],
  ["oblien", "oblien"],
  ["cloudflare", "cloudflare"],
] as const)(
  "keeps the empty %s action scoped to its account, including connection recovery",
  async (provider, credential) => {
    const copy = baseDictionary.servers.accountInventory;
    h.inventory.mockResolvedValue([]);
    h.history.mockResolvedValue([]);
    h.attached.mockResolvedValue([]);
    const credentials = (status: string) => ({
      data: [{ id: accountId, name: "Production", provider: credential, status, publicFields: provider === "cloudflare" ? { manageWorkers: "on", manageDns: "off" } : {} }],
    });
    h.list.mockResolvedValue(credentials("active"));
    await render(panel(null, null, provider));
    expect(host.querySelector("h2")?.textContent).toBe(
      baseDictionary.billing.providerReports.account,
    );
    const permissions = host.querySelector<HTMLDetailsElement>("details")!;
    expect(permissions.querySelector("summary")?.textContent).toContain(baseDictionary.servers.compute.setup.accountPermissions);
    expect(permissions.open).toBe(false);
    expect(host.textContent).toContain(copy.emptyResources);
    expect(host.querySelector("[data-illustration]")).toBeNull();
    expect(host.querySelector("aside a[href*='/compute?']")?.getAttribute("href")).toBe(
      `/providers/${provider}/compute?credentialId=${accountId}&from=account`,
    );
    h.org = "org-2";
    h.list.mockResolvedValue(credentials("invalid"));
    await render(panel(accountId, null, provider));
    expect(host.textContent).toContain(copy.checkConnection);
    expect(host.querySelector('aside a[href*="/compute?"]')).toBeNull();
    expect(host.querySelector('a[href*="credentialId="]')).toBeNull();
    expect(
      host.querySelectorAll(
        `a[href="/settings?tab=connections&provider=${provider}&from=providers&account=${accountId}"]`,
      ),
    ).toHaveLength(1);
  },
);
