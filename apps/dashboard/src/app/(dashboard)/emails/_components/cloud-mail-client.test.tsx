// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { I18nProvider } from "@/components/i18n-provider";
import * as clipboard from "@/lib/clipboard";
import { PlatformProvider } from "@/context/PlatformContext";
import { ModalProvider } from "@/context/ModalContext";
import { EmailPlans } from "@/components/billing/EmailPlans";
import { CloudPurchaseProvider, CloudPurchaseTabs } from "@/components/billing/CloudPurchaseContext";
import { BillingHeader } from "../../billing/_components/BillingHeader";
import { DedicatedMailAppStatus } from "./dedicated-mail-installation";
import { MailConsole } from "./mail-console";
import { DnsHoldBanner } from "./dns-hold-banner";
import { InstanceSending } from "./admin/instance-sending";
import MailWizardPage from "../../apps/new/mail/page";
import WebmailPage from "../webmail/page";
import DeployMailPage from "../../(deployment)/deploy/mail/page";

const h = vi.hoisted(() => ({
  query: "",
  catalog: vi.fn(),
  summary: vi.fn(),
  order: vi.fn(),
  registry: vi.fn(),
  status: vi.fn(),
  setup: vi.fn(),
  saveRelay: vi.fn(),
  external: vi.fn(),
  managed: vi.fn(),
  activate: vi.fn(),
  checkout: vi.fn(),
  previewChange: vi.fn(),
  confirmChange: vi.fn(),
  changeStatus: vi.fn(),
  cancelChange: vi.fn(),
  navigate: vi.fn(),
  replace: vi.fn(),
  stats: vi.fn(),
  mailboxDomains: vi.fn(),
  dnsConnections: vi.fn(),
  mailboxPlan: vi.fn(),
  mailboxApply: vi.fn(),
  addMailboxDomain: vi.fn(),
  mailboxDns: vi.fn(),
  pendingDns: vi.fn(async () => ({ pending: [] })),
  acknowledgeDns: vi.fn(async () => ({ ok: true })),
  scanDns: vi.fn(),
  mailboxes: vi.fn(),
  createMailbox: vi.fn(),
  updateMailbox: vi.fn(),
  removeMailbox: vi.fn(),
  purgeMailbox: vi.fn(),
  sendingScope: vi.fn(),
  sendingDomains: vi.fn(),
  connectDomain: vi.fn(),
  inboxDnsPlan: vi.fn(),
  inboxDnsApply: vi.fn(),
  senderDnsPlan: vi.fn(),
  senderDnsApply: vi.fn(),
  configureInboxDomain: vi.fn(),
  openWebmailApp: vi.fn(), startDedicatedInbox: vi.fn(),
  sender: vi.fn(),
  deliverability: vi.fn(), enableReturnPath: vi.fn(), returnPathDnsPlan: vi.fn(), returnPathDnsApply: vi.fn(),
  verifySender: vi.fn(),
  testEmail: vi.fn(),
  message: vi.fn(),
  sendingKeys: vi.fn(),
  issueKey: vi.fn(),
  revokeKey: vi.fn(),
  sendingUsage: vi.fn(),
  sendingQueue: vi.fn(),
  buyRecipientPack: vi.fn(),
  identityUsage: vi.fn(),
  setCap: vi.fn(),
  destinations: vi.fn(),
  linked: false, startConnect: vi.fn(), relay: vi.fn(), enableApiRelay: vi.fn(), disableApiRelay: vi.fn(), apiRelay: vi.fn(), webmailKey: vi.fn(), connectWebmail: vi.fn(),
}));
vi.mock("@/context/CloudContext", () => ({ useCloud: () => ({
  connected: h.linked, cloudUser: h.linked ? { organizationId: "cloud-org" } : null, startConnect: h.startConnect,
}) }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  mailAdminApi: {
    relay: { get: h.relay, save: h.saveRelay },
    dns: { scan: h.scanDns },
    stats: { get: h.stats }, domains: { list: h.mailboxDomains, create: h.addMailboxDomain, getDns: h.mailboxDns, dnsPlan: h.mailboxPlan, dnsApply: h.mailboxApply, pendingDns: h.pendingDns, acknowledgeDns: h.acknowledgeDns },
    mailboxes: { list: h.mailboxes, create: h.createMailbox, update: h.updateMailbox, softDelete: h.removeMailbox, hardDelete: h.purgeMailbox },
  },
  systemApi: { getServerById: async (id: string) => ({ id, name: "Mail host", sshHost: "192.0.2.1" }) },
  mailApi: {
    listMailServers: h.registry,
    getStatus: h.status,
    streamSetup: h.setup,
    webmail: { deployExternal: h.external, deployAsProject: h.managed },
  },
}));
vi.mock("@/lib/api/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/credentials")>()),
  credentialsApi: {
    list: async () => ({ data: [{ id: "cred_1", name: "Team", provider: "cloudflare", status: "active", publicFields: { manageDns: "on" } }] }),
    providers: async () => ({ data: [] }),
  },
}));
vi.mock("@/lib/api/dns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/dns")>()),
  dnsApi: { listCredentials: h.dnsConnections },
}));
vi.mock("@/hooks/useServerDestinations", () => ({ useServerDestinations: h.destinations }));
vi.mock("@/lib/auth-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-client")>()),
  authClient: { organization: { getActiveMemberRole: async () => ({ data: { role: "admin" } }) } },
  useSession: () => ({ data: { user: { id: "user-test" }, session: {} }, isPending: false }),
}));
vi.mock("@/components/billing/useCloudBilling", () => ({ useCloudPlans: h.catalog }));
vi.mock("@/lib/api/managed-mail", () => {
  const managedMailApi = {
    hostedSending: async () => ({ configured: false }), webmailKey: h.webmailKey, connect: h.connectWebmail, enableApiRelay: h.enableApiRelay, disableApiRelay: h.disableApiRelay, apiRelay: h.apiRelay,
    domains: h.sendingDomains, domain: h.connectDomain, sender: h.sender, verify: h.verifySender, keys: h.sendingKeys, usage: h.sendingUsage, queue: h.sendingQueue, buyRecipientPack: h.buyRecipientPack,
    testEmail: h.testEmail, message: h.message, issueKey: h.issueKey, revoke: h.revokeKey,
    identityUsage: h.identityUsage, setCap: h.setCap,
    inboxDnsPlan: h.inboxDnsPlan, inboxDnsApply: h.inboxDnsApply, configureInboxDomain: h.configureInboxDomain,
    senderDnsPlan: h.senderDnsPlan, senderDnsApply: h.senderDnsApply,
    deliverability: h.deliverability, enableReturnPath: h.enableReturnPath,
    returnPathDnsPlan: h.returnPathDnsPlan, returnPathDnsApply: h.returnPathDnsApply,
    summary: h.summary, openWebmailApp: h.openWebmailApp, startDedicatedInbox: h.startDedicatedInbox,
    order: h.order,
    activate: h.activate,
    checkout: h.checkout,
    previewChange: h.previewChange,
    confirmChange: h.confirmChange,
    changeStatus: h.changeStatus,
    cancelChange: h.cancelChange,
  };
  return { managedMailApi, createManagedMailApi: (id: string) => { h.sendingScope(id); return managedMailApi; } };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.navigate, replace: h.replace, refresh: vi.fn() }),
  usePathname: () => "/emails",
  useSearchParams: () => new URLSearchParams(h.query),
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  h.deliverability.mockReset();
  h.dnsConnections.mockResolvedValue({ data: [] });
  h.inboxDnsPlan.mockResolvedValue({ data: { status: "none", records: [] } });
  h.query = "";
  h.scanDns.mockResolvedValue({ checks: [], scannedAt: 0 });
  h.linked = false;
  h.relay.mockResolvedValue({ relay: null });
  h.identityUsage.mockResolvedValue({ usage: null, canEdit: true });
  h.sendingQueue.mockResolvedValue({ queue: null });
  h.sendingUsage.mockResolvedValue({ usedPeriod: 4, reservedPeriod: 2, policy: { period: 500 } });
  h.catalog.mockReturnValue({ loading: true });
  h.destinations.mockReturnValue({
    data: { servers: [] },
    loading: false,
    organizationId: "org-test",
  });
  h.summary.mockResolvedValue({
    plan: "included",
    service: null,
    limits: { domains: 1, mailboxes: 1, storageMB: 1024, recipients: 500 },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([
  ["Emails", MailConsole],
  ["catalog mail wizard", MailWizardPage],
  ["webmail signpost", WebmailPage],
  ["mail-backed deployment link", DeployMailPage],
] as const)("%s offers a shared mail service and retains external webmail", async (_name, Page) => {
  await act(async () =>
    root.render(
      <PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud">
        <I18nProvider>
          <Page />
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
  expect(container.querySelector("h1")?.textContent).toBe("OpenShip Mail");
  expect(container.querySelector('input[aria-label="Sender domain"]')).not.toBeNull();
  expect(container.querySelector('a[href="/emails?mailView=sending"]')?.textContent).toBe("Manage sending");
  const options = container.querySelector<HTMLButtonElement>('button[aria-label="Email options"]')!;
  await act(async () => options.click());
  expect(container.textContent).toContain("Manage webmail apps");
  const connect = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Connect existing mail server",
  )!;
  await act(async () => connect.click());
  expect(h.navigate).toHaveBeenCalledWith("/emails?mailView=connect", { scroll: false });
  expect(container.textContent).toContain("Included with compute");
  expect(h.catalog).not.toHaveBeenCalled();
  expect(h.summary).toHaveBeenCalledTimes(1);
  expect(container.textContent).not.toContain("Host my own mail server");
  for (const request of [h.registry, h.status, h.setup, h.external, h.managed])
    expect(request).not.toHaveBeenCalled();
});

it("shows the included plan but directs setup to the owner when the member lacks sender access", async () => {
  h.query = "tab=domains";
  h.summary.mockResolvedValue({ plan: "included", service: null, canManageMailBilling: false, canManageSenders: false });
  await act(async () => root.render(
    <PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud">
      <I18nProvider><MailConsole /></I18nProvider>
    </PlatformProvider>,
  ));
  expect(container.textContent).toContain("Included with compute");
  expect(container.textContent).toContain("Ask your workspace owner");
  expect(container.textContent).not.toContain("Activate mailboxes");
  expect(container.querySelector('input[aria-label="Sender domain"]')).toBeNull();
  expect(h.sendingDomains).not.toHaveBeenCalled();
});

it("lets a workspace admin configure included sending without offering billing or mailbox activation", async () => {
  const summary = { plan: "included", service: null, canManageMailBilling: false, canManageSenders: true };
  h.summary.mockResolvedValue(summary);
  await renderView("tab=domains");
  expect(container.querySelector('input[aria-label="Sender domain"]')).not.toBeNull();
  await renderView("tab=mailboxes");
  expect(container.textContent).toContain("workspace owner can activate mailboxes");
  expect(container.textContent).not.toContain("Activate mailboxes");
  const domain = { id: "sender-admin", domain: "app.example", state: "ready", records: [] };
  h.summary.mockResolvedValue({ ...summary, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [domain] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sender.mockResolvedValue(domain);
  h.identityUsage.mockResolvedValue({ usage: null, canEdit: false });
  await renderView("tab=sending&senderId=sender-admin");
  expect(buttonNamed("Create API key").disabled).toBe(false);
  expect(container.textContent).not.toContain("Change plan");
  expect(container.textContent).not.toContain("Send test email");
  expect(h.activate).not.toHaveBeenCalled();
  expect(h.checkout).not.toHaveBeenCalled();
});

it("opens hosted webmail after activation and offers client settings once a mailbox exists", async () => {
  const service = {
    id: "managed-mail-test",
    placement: "standard",
    hostname: "imap.slot.example.test",
    webmailUrl: "https://webmail.slot.example.test",
  };
  h.query = "mailView=mailboxes";
  h.activate.mockResolvedValue(service);
  h.stats.mockResolvedValueOnce({
    inbox: { total: 0, domains: [] },
    domains: { total: 0, active: 0 },
    mailboxes: { total: 0, active: 0 },
    aliases: { total: 0 },
    storageBytes: 0,
    messages: 0,
  });
  h.stats.mockResolvedValue({
    inbox: { total: 20, domains: [
      { domain: "example.test", messages: 13, mailboxes: [{ username: "hello@example.test", messages: 13 }] },
      { domain: "studio.test", messages: 7, mailboxes: [{ username: "hello@studio.test", messages: 7 }] },
    ] },
    domains: { total: 2, active: 2 },
    mailboxes: { total: 2, active: 2 },
    aliases: { total: 0 },
    storageBytes: 0,
    messages: 0,
  });
  await act(async () =>
    root.render(
      <PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud">
        <I18nProvider>
          <ModalProvider><MailConsole /></ModalProvider>
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
  const activate = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Activate mailboxes",
  );
  expect(activate).toBeDefined();
  const pageHeader = () => container.querySelector("h1")?.closest("header")?.textContent;
  expect(pageHeader()).toContain("Included with compute");
  expect(pageHeader()).not.toContain("Shared mailboxes");
  await act(async () => activate!.click());
  expect(pageHeader()).toContain("Shared mailboxes");
  const login = container.querySelector('a[aria-label="Open webmail (webmail.slot.example.test)"]');
  expect(login?.textContent).toContain("webmail.slot.example.test");
  expect(login?.getAttribute("href")).toBe("https://webmail.slot.example.test/");
  expect(container.textContent).toContain("No domains yet");
  await act(async () => buttonNamed("Add domain").click());
  expect(new URLSearchParams(h.navigate.mock.lastCall![0]).get("tab")).toBe("domains");
  expect(container.textContent).not.toContain(service.hostname);
  expect(container.textContent).not.toContain("Incoming · IMAP");
  expect(h.identityUsage).toHaveBeenCalledExactlyOnceWith("senders");
  await act(async () => container.querySelector<HTMLButtonElement>('section[aria-label="Mailbox activity"] button[aria-label="Refresh"]')!.click());
  const settings = container.querySelector("details");
  expect(settings?.open).toBe(true);
  expect(settings?.querySelector("summary")?.textContent).toBe("Protocol settings");
  expect(settings?.textContent).toContain("Incoming · IMAP");
  expect(settings?.textContent).toContain("993 · TLS");
  expect(settings?.textContent).toContain("Outgoing · SMTP");
  expect(settings?.textContent).toContain("587 · STARTTLS");
  const smtpUrl = new URL(settings!.querySelector("a")!.href, "http://localhost");
  expect(smtpUrl.searchParams.get("tab")).toBe("sending");
  expect(smtpUrl.searchParams.get("senderView")).toBe("smtp");
  expect(smtpUrl.hash).toBe("#smtp-settings");
  expect(settings?.textContent).toContain(service.hostname);
  expect(container.textContent).toContain("Mailboxes");
  expect(h.stats).toHaveBeenCalledWith(service.id, { inbox: true });
  expect(container.textContent).toContain("Inbox messages");
  expect(container.textContent).toContain("hello@example.test");
  const activity = container.querySelector('section[aria-label="Mailbox activity"]')!;
  expect(activity.querySelectorAll("header")).toHaveLength(1);
  expect(activity.querySelector("header")?.textContent).toContain("20 Inbox messages");
  const studio = activity.querySelector('li[aria-label="hello@studio.test"]')!;
  const actions = studio.querySelector<HTMLButtonElement>('[aria-label="Actions for hello@studio.test"]')!;
  h.mailboxes.mockResolvedValueOnce({ mailboxes: [{ username: "hello@studio.test" }], readOnly: true });
  await act(async () => actions.click());
  expect(h.mailboxes).toHaveBeenLastCalledWith(service.id, "studio.test");
  expect([...studio.querySelectorAll("button")].find(button => button.textContent === "Delete")?.disabled).toBe(true);
  await act(async () => actions.click());
  expect(studio.querySelector("dd")?.textContent).toBe("7");
  expect(studio.querySelector("h3 a")?.getAttribute("href")).toContain("domain=studio.test");
  const edit = studio.querySelector<HTMLButtonElement>(
    '[aria-label="Edit sending limit for hello@studio.test"]',
  )!;
  expect(edit.querySelector('[role="meter"]')).toBeNull();
  expect(edit.textContent).toContain("From plan allowance");
  expect(activity.textContent).not.toContain("/ 500");
  await act(async () => edit.click());
  const drawer = document.querySelector<HTMLElement>(
    '[role="dialog"][aria-label="Mailbox sending limit"]',
  )!;
  await act(async () =>
    drawer.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click(),
  );
  const input = drawer.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(input.min).toBe("0");
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, "0");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () =>
    drawer
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  h.setCap.mockRejectedValueOnce(new Error("Provider unavailable"));
  await act(async () => {
    save();
  });
  expect(h.setCap).toHaveBeenLastCalledWith("senders", "hello@studio.test", 0);
  expect(drawer.querySelector('[role="alert"]')?.textContent).toContain("Provider unavailable");
  h.setCap.mockResolvedValueOnce({ success: true });
  h.summary.mockResolvedValue({
    service,
    plan: "included",
    sendingConfigured: true,
    limits: { domains: 1, mailboxes: 1, storageMB: 1024, recipients: 500 },
  });
  h.identityUsage.mockResolvedValueOnce({
    canEdit: true,
    usage: {
      data: [{ identity: "HELLO@STUDIO.TEST", monthlyCap: 0, accepted: 4, pending: 2 }],
      unattributed: { accepted: 220, pending: 0 },
      resetAt: "2026-12-01T00:00:00Z",
      monthStart: "2026-11-01T00:00:00Z",
    },
  });
  await act(async () => {
    save();
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(studio.textContent).toContain("Sending blocked");
  expect(h.summary).toHaveBeenCalledTimes(2);
  await act(async () =>
    studio
      .querySelector<HTMLButtonElement>('[aria-label="Edit sending limit for hello@studio.test"]')!
      .click(),
  );
  const savedDrawer = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(savedDrawer.textContent).toContain("4 accepted · 2 pending");
  expect(savedDrawer.textContent).toContain("220 accepted");
  await act(async () =>
    savedDrawer.querySelector<HTMLInputElement>('input[type="radio"]')!.click(),
  );
  await act(async () => {
    savedDrawer
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(h.setCap).toHaveBeenLastCalledWith("senders", "hello@studio.test", null);
  const sidebar = container.querySelector("aside")!;
  expect(sidebar.textContent).toContain("Protocol settings");
  const filter = sidebar.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
  await act(async () => filter.click());
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
    option => option.textContent?.includes("example.test"),
  )!;
  expect(option.textContent).toContain("1 mailbox · 13 Inbox messages");
  await act(async () => option.click());
  expect(activity.querySelector("header")?.textContent).toContain("13 Inbox messages");
  expect(activity.querySelectorAll("li")).toHaveLength(1);
  expect(activity.querySelector('li[aria-label="hello@example.test"] dd')?.textContent).toBe("13");
  expect(h.stats).toHaveBeenCalledTimes(2);
  expect(h.registry).not.toHaveBeenCalled();
});

async function renderView(query = "") {
  h.query = query;
  await act(async () =>
    root.render(
      <PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud" cloudApiUrl="https://api.cloud.example.test">
        <I18nProvider>
          <ModalProvider><MailConsole /></ModalProvider>
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
}

async function openInboxSetup() {
  const link = container.querySelector<HTMLAnchorElement>('a[href*="mailView=add-domain"]')!;
  expect(link.textContent).toBe("Add mailbox domain");
  await renderView(link.search.slice(1));
}

function buttonNamed(label: string, root: ParentNode = container) {
  const button = [...root.querySelectorAll("button")].find(
    (item) => item.textContent === label,
  );
  expect(button).toBeDefined();
  return button!;
}

async function chooseDnsMethod(root: ParentNode, method = "cloudflare") {
  const option = root.querySelector<HTMLInputElement>(`input[type="radio"][value="${method}"]`)!;
  expect(option.checked).toBe(false);
  await act(async () => option.click());
}

function domainSetup() {
  return container.querySelector<HTMLFormElement>('[role="region"] form[aria-label]')!;
}

async function enterDomainSetup(label: string) {
  await act(async () => buttonNamed(label).click());
  const params = new URLSearchParams(h.navigate.mock.lastCall![0]);
  expect(params.get("tab")).toBe("domains");
  expect(params.get("mailView")).toBe("add-domain");
  expect(params.get("serviceId")).toBe(new URLSearchParams(h.query).get("serviceId"));
  await renderView(params.toString());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Domains");
}

async function submitDomainStep() {
  await act(async () => domainSetup().querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
}

it("keeps the inbox preview through activation and opens the first mailbox domain setup", async () => {
  const id = "managed-mail-test";
  h.summary.mockResolvedValue({ plan: "included", limits: { storageMB: 1024 }, service: { id, placement: "standard" } });
  let finishLoading!: (value: { domains: [] }) => void;
  h.mailboxDomains.mockImplementationOnce(() => new Promise(resolve => { finishLoading = resolve; }));
  h.addMailboxDomain.mockResolvedValue({ domain: { domain: "team.test" } });
  await renderView("tab=mailboxes&serviceId=" + id);
  const preview = () => container.querySelector('a[href="/mail/inbox-preview.webp"] img');
  expect(preview()).toBeNull();
  await act(async () => finishLoading({ domains: [] }));
  expect(preview()).not.toBeNull();
  expect(h.mailboxes).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Activate mailboxes");

  await enterDomainSetup("Add domain");
  const setupForm = domainSetup();
  expect(setupForm.querySelector("details")?.open).toBe(false);
  const quota = setupForm.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(setupForm.textContent).toContain("Your plan includes 1 GB shared across mailboxes.");
  expect(quota.max).toBe("1");
  quota.value = "1.01";
  expect(quota.validity.rangeOverflow).toBe(true);
  quota.value = "1";
  expect(quota.checkValidity()).toBe(true);
  const input = document.querySelector<HTMLInputElement>('form input[placeholder="acme.com"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "team.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.form?.textContent).not.toContain("openship-mail=");
  await act(async () => input.form!.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  await submitDomainStep();
  expect(h.addMailboxDomain).not.toHaveBeenCalled();
  expect(domainSetup().textContent).toContain("openship-mail=" + id);
  const copyButtons = domainSetup().querySelectorAll<HTMLButtonElement>("button[title]");
  expect(copyButtons.length).toBeGreaterThanOrEqual(2);
  expect([...copyButtons].every(button => button.type === "button")).toBe(true);
  h.inboxDnsPlan.mockResolvedValue({ data: { status: "matched", provider: "cloudflare", zoneName: "team.test", credentialId: "cred_1", planId: "mail-plan",
    records: [{ name: "_openship-mail.team.test", type: "TXT", action: "create", desired: "openship-mail=" + id }] } });
  h.inboxDnsApply.mockResolvedValue({ data: { provisioned: true, records: [] } });
  expect(h.inboxDnsPlan).not.toHaveBeenCalled();
  await chooseDnsMethod(domainSetup());
  expect(h.inboxDnsPlan).toHaveBeenCalledExactlyOnceWith(id, { domain: "team.test", stage: "ownership" }, "cred_1");
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
  const apply = [...domainSetup().querySelectorAll("button")].find(b => b.textContent?.trim() === "Auto-configure DNS");
  expect(apply?.type).toBe("button");
  await act(async () => apply!.click());
  expect(h.inboxDnsApply).toHaveBeenCalledExactlyOnceWith(id, { domain: "team.test", stage: "ownership" }, "mail-plan");
  expect(h.addMailboxDomain).not.toHaveBeenCalled();
  await act(async () => [...domainSetup().querySelectorAll("button")].find(b => b.textContent?.trim() === "Back")!.click());
  expect(domainSetup().querySelector("input")?.value).toBe("team.test");
  expect(domainSetup().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  await submitDomainStep();
  await submitDomainStep();
  expect(h.addMailboxDomain).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ domain: "team.test" }));
  expect(h.connectDomain).not.toHaveBeenCalled();
  expect(h.replace).toHaveBeenCalledWith("?tab=dns&serviceId=" + id + "&domain=team.test", { scroll: false });
});

it("opens paid mailbox plans at the included sending-domain limit and keeps the domain on dismissal", async () => {
  const id = "managed-mail-shared";
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: "included", product: "mailboxes", sendingDomainLimit: 1,
    service: { id, placement: "standard", hostname: "mx.pool.test" } });
  h.connectDomain.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_SENDING_DOMAIN_LIMIT" }));
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  await renderView("tab=mailboxes&serviceId=" + id);
  await enterDomainSetup("Add domain");
  const input = domainSetup().querySelector<HTMLInputElement>('input[name="domain"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "second.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submitDomainStep();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Add more sending domains");
  expect(domainSetup().querySelector('[role="alert"]')).toBeNull();
  expect(h.checkout).not.toHaveBeenCalled();
  expect(h.addMailboxDomain).not.toHaveBeenCalled();
  await act(async () => [...dialog.querySelectorAll("button")].find(button => button.textContent === "Choose Team")!.click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "mailboxes");
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(input.value).toBe("second.test");
  h.connectDomain.mockResolvedValue({ id: "new", domain: "second.test", state: "pending_dns", records: [] });
  await submitDomainStep();
  expect(domainSetup().textContent).toContain("Verify");
});

it("offers mailbox capacity when a hosted mailbox cannot be created and keeps the draft", async () => {
  const id = "managed-mail-shared";
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: "included", product: "mailboxes", limits: { mailboxes: 1, domains: 10 },
    service: { id, placement: "standard", hostname: "mx.pool.test" } });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "studio.test", active: true }] });
  h.mailboxes.mockResolvedValue({ mailboxes: [] });
  h.createMailbox.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_MAILBOX_LIMIT" }));
  await renderView("tab=mailboxes&domain=studio.test&serviceId=" + id);
  await act(async () => buttonNamed("Add mailbox").click());
  const form = document.querySelector<HTMLFormElement>('form')!;
  const localPart = form.querySelector<HTMLInputElement>('input')!;
  const password = form.querySelector<HTMLInputElement>('input[type="password"]')!;
  await act(async () => {
    for (const [input, value] of [[localPart, "support"], [password, "local-test-password"]] as const) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const picker = document.getElementById("email-plans");
  expect(picker?.textContent).toContain("Choose Team");
  expect(h.checkout).not.toHaveBeenCalled();
  const dialog = picker!.closest('[role="dialog"]')!;
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  expect(localPart.value).toBe("support");
  expect(password.isConnected).toBe(true);
});

it.each([true, false])("limits renewal details and actions to billing managers (access %s)", async canManageMailBilling => {
  mockMailPlans();
  h.summary.mockResolvedValue({
    plan: "solo", product: "sending", mailboxPlan: null, service: null, canManageMailBilling,
    subscriptionTarget: "account", subscriptionPlan: { product: "sending", plan: "solo", renewalGrace: {
      phase: "processing", paidThrough: "2027-01-20T12:30:00Z", deadline: "2027-01-22T12:30:00Z",
    } },
  });
  h.changeStatus.mockResolvedValue({ change: null, pending: false });
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  await renderView("tab=sending&mailProduct=sending");
  expect(container.textContent?.includes("Renewal processing")).toBe(canManageMailBilling);
  expect(container.textContent).not.toContain("Change plan");
  expect(container.textContent).not.toContain("Review payment");
  expect(h.checkout).not.toHaveBeenCalled();
});

it.each(["more domains", "at maximum", "ownership conflict"])("handles a paid sender registration with %s", async scenario => {
  const limit = scenario === "at maximum" ? 50 : 10;
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: "solo", product: "sending", mailboxPlan: null, sendingDomainLimit: limit,
    subscriptionTarget: "account", subscriptionPlan: { product: "sending", plan: "solo" }, service: null });
  h.changeStatus.mockResolvedValue({ change: null, pending: false });
  h.connectDomain.mockRejectedValueOnce(new ApiError(409, "Conflict", scenario === "ownership conflict"
    ? { code: "MAIL_DOMAIN_UNAVAILABLE", error: "Domain already in use" } : { code: "MAIL_SENDING_DOMAIN_LIMIT" }));
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  await renderView("tab=sending&mailProduct=sending");
  const input = container.querySelector<HTMLInputElement>('input[name="domain"]')!;
  expect(input, container.textContent ?? "").not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "another.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (scenario === "ownership conflict") {
    expect(dialog).toBeNull();
    expect(container.textContent).toContain("Domain already in use");
  } else if (scenario === "at maximum") {
    expect(dialog?.querySelector('a[href*="support"]')).not.toBeNull();
    expect(dialog?.textContent).not.toContain("Choose Team");
  } else {
    h.previewChange.mockRejectedValueOnce(new Error("Preview unavailable"));
    await act(async () => [...dialog!.querySelectorAll("button")].find(button => button.textContent === "Choose Team")!.click());
    expect(h.previewChange).toHaveBeenCalledWith("account", expect.objectContaining({ plan: "team" }));
  }
  expect(h.checkout).not.toHaveBeenCalled();
});

it("reviews a dedicated domain upgrade on the existing mail server subscription", async () => {
  mockMailPlans();
  const id = "managed-mail-business";
  const service = { id, placement: "dedicated", hostname: "mx.test", plan: "solo", storageGB: 100 };
  h.summary.mockImplementation(async (selected?: string) => selected
    ? { service, plan: "solo", product: "dedicated", subscriptionTarget: id, sendingDomainLimit: 10 }
    : { services: [service], plan: "included", product: "mailboxes" });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  h.changeStatus.mockResolvedValue({ change: null, pending: false });
  h.connectDomain.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_SENDING_DOMAIN_LIMIT" }));
  await renderView("tab=mailboxes&serviceId=" + id);
  await enterDomainSetup("Add domain");
  const input = domainSetup().querySelector<HTMLInputElement>('input[name="domain"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "second.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submitDomainStep();
  const picker = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => [...picker.querySelectorAll("button")].find(button => button.textContent === "Choose Team")!.click());
  const review = document.querySelector<HTMLInputElement>('input[type="radio"][value="100"]')?.closest('[role="dialog"]');
  expect(review?.textContent).toContain("Dedicated mail server");
  expect(h.changeStatus).toHaveBeenCalledWith(id);
  expect(h.checkout).not.toHaveBeenCalled();
  expect(h.previewChange).not.toHaveBeenCalled();
});

it.each([true, false])("sets up a mailbox and sender from one hostname, sender available: %s", async (available) => {
  const serviceId = "managed-mail-shared";
  h.summary.mockResolvedValue({ plan: "included", service: { id: serviceId, placement: "standard", hostname: "mx.pool.test" } });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  h.addMailboxDomain.mockResolvedValue({ domain: { domain: "studio.test" } });
  const signing = ["alpha", "bravo", "charlie"].map(key => ({
    type: "CNAME", name: key + "._domainkey.studio.test", value: key + ".dkim.provider.test", status: "pending",
  }));
  if (available) h.connectDomain.mockResolvedValue({ id: "studio", domain: "studio.test", state: "pending_dns",
    records: [{ type: "TXT", name: "_oblien-mail.studio.test", value: "verify=provider", status: "pending" }, ...signing] });
  else h.connectDomain.mockRejectedValueOnce(new Error("Sender unavailable"));
  await renderView("tab=mailboxes&serviceId=" + serviceId);
  await enterDomainSetup("Add domain");
  const input = document.querySelector<HTMLInputElement>('form input[placeholder="acme.com"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "studio.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.form!.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  await submitDomainStep();
  if (available) {
    expect(domainSetup().textContent).toContain("verify=provider");
    expect(domainSetup().textContent).not.toContain("_openship-mail");
    const rows = domainSetup().querySelectorAll('ul[aria-label="DNS records"] > li');
    expect([...rows].map(row => row.querySelector("span")?.textContent)).toEqual(["TXT", "CNAME", "CNAME", "CNAME", "MX"]);
    for (const [i, record] of signing.entries()) {
      expect(rows[i + 1].textContent).toContain(record.name);
      expect(rows[i + 1].textContent).toContain(record.value);
    }
    expect(rows[4].textContent).toContain("mx.pool.test");
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(undefined);
    try {
      await act(async () => domainSetup().querySelector<HTMLButtonElement>('button[aria-label="Copy all"]')!.click());
      expect(copy).toHaveBeenLastCalledWith([
        "Type\tName\tValue\tPriority",
        "TXT\t_oblien-mail.studio.test\tverify=provider\t",
        ...signing.map(record => ["CNAME", record.name, record.value, ""].join("\t")),
        "MX\tstudio.test\tmx.pool.test\t10",
      ].join("\n"));
      await act(async () => rows[1].querySelector<HTMLElement>('button[aria-label="Copy · Name"]')!.click());
      expect(copy).toHaveBeenLastCalledWith(signing[0].name);
      expect(rows[1].querySelector('[aria-label="Copy · Name"]')?.getAttribute("data-copied")).toBe("true");
      expect(rows[1].querySelector('[aria-label="Copy · Value"]')?.getAttribute("data-copied")).toBe("false");
      expect(rows[2].querySelector('[aria-label="Copy · Name"]')?.getAttribute("data-copied")).toBe("false");
      await act(async () => rows[1].querySelector<HTMLElement>('button[aria-label="Copy · Value"]')!.click());
      expect(copy).toHaveBeenLastCalledWith(signing[0].value);
    } finally {
      copy.mockRestore();
    }
    await chooseDnsMethod(domainSetup());
    expect(h.inboxDnsPlan).toHaveBeenCalledWith(serviceId, { domain: "studio.test", stage: "ownership", senderId: "studio" }, "cred_1");
  } else {
    expect(domainSetup().textContent).toContain("Sender unavailable");
    expect(h.addMailboxDomain).not.toHaveBeenCalled();
    await act(async () => domainSetup().querySelector<HTMLElement>('[role="switch"]')!.click());
    await submitDomainStep();
  }
  h.sender.mockResolvedValue({ id: "studio", domain: "studio.test", state: "ready", records: signing });
  await submitDomainStep();
  expect(h.addMailboxDomain).toHaveBeenCalledExactlyOnceWith(serviceId, expect.objectContaining({ domain: "studio.test" }));
  expect(h.connectDomain).toHaveBeenCalledExactlyOnceWith("studio.test");
  expect(h.verifySender).not.toHaveBeenCalled();
  if (available) {
    expect(h.addMailboxDomain).toHaveBeenCalledWith(serviceId, expect.objectContaining({ senderId: "studio" }));
    expect(h.connectWebmail).toHaveBeenCalledExactlyOnceWith(serviceId, "studio");
  } else {
    expect(h.connectWebmail).not.toHaveBeenCalled();
  }
  expect(h.replace).toHaveBeenCalledWith("?tab=dns&serviceId=" + serviceId + "&domain=studio.test", { scroll: false });
});

it("keeps pending ownership retryable and shows the signing records after the retry succeeds", async () => {
  const serviceId = "managed-mail-shared";
  const domain = "studio.test";
  const message = "The sending provider has not confirmed domain ownership yet.";
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, service: { id: serviceId, placement: "standard" } });
  h.sendingDomains.mockResolvedValue({ data: [{ id: "studio", domain }] });
  h.sender.mockResolvedValue({ id: "studio", domain, state: "pending_dns", records: [
    { type: "TXT", name: "_oblien-mail." + domain, value: "verify=workspace", status: "pending" },
  ] });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  h.addMailboxDomain.mockRejectedValueOnce(new ApiError(409, "", { code: "MAIL_DNS_PROOF_REQUIRED", error: message }));
  await renderView("tab=sending&serviceId=" + serviceId + "&senderId=studio");
  await enterDomainSetup("Add inboxes for this domain");
  await submitDomainStep();
  expect(domainSetup().querySelector('[role="alert"]')).toBeNull();
  expect(domainSetup().querySelector('[role="status"]')?.textContent).toContain("Check the ownership TXT record");
  expect(domainSetup().querySelector('[role="status"]')?.textContent).toContain("Last checked");
  expect(domainSetup().textContent).toContain("verify=workspace");
  expect(domainSetup().querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);

  const records = ["first", "second", "third"].map(key => ({
    type: "CNAME", name: key + "._domainkey." + domain, value: key + ".dkim.provider.test", status: "pending",
  }));
  h.sender.mockResolvedValue({ id: "studio", domain, state: "verifying", records });
  h.addMailboxDomain.mockResolvedValue({ domain: { domain, active: true } });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true }] });
  await submitDomainStep();
  for (const record of records) expect(domainSetup().textContent).toContain(record.value);
  expect(h.verifySender).not.toHaveBeenCalled();
  expect(h.connectWebmail).not.toHaveBeenCalled();
  h.verifySender.mockResolvedValue({ id: "studio", domain, state: "ready", records });
  h.connectWebmail.mockRejectedValueOnce(new Error("Relay temporarily unavailable"));
  await submitDomainStep();
  expect(domainSetup().querySelector('[role="alert"]')?.textContent).toBe("Relay temporarily unavailable");
  await submitDomainStep();
  expect(h.verifySender).toHaveBeenCalledExactlyOnceWith("studio");
  expect(h.connectWebmail).toHaveBeenCalledTimes(2);
  expect(h.addMailboxDomain).toHaveBeenCalledTimes(2); // one ownership failure, one creation
  const dnsRoute = "?tab=dns&serviceId=" + serviceId + "&domain=" + domain;
  expect(h.replace).toHaveBeenCalledWith(dnsRoute, { scroll: false });
  h.mailboxDns.mockResolvedValue({ records: { mx: { type: "MX", name: domain, value: "mx.pool.test", priority: 10 } } });
  await renderView(dnsRoute.slice(1));
  expect(container.textContent).not.toContain("verify=workspace");
  for (const record of records) expect(container.textContent).toContain(record.value);

});

it("shows the receiving MX and advances an existing hosted sender to its provider-issued signing and bounce records", async () => {
  const serviceId = "managed-mail-shared";
  const domain = "studio.test";
  const sender = { id: "studio", domain, state: "pending_dns", records: [
    { type: "TXT", name: "_oblien-mail." + domain, value: "verify=workspace", status: "pending" },
  ] };
  h.summary.mockResolvedValue({ plan: "included", sendingConfigured: true,
    service: { id: serviceId, placement: "standard", hostname: "mail.pool.test" } });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true }] });
  h.mailboxDns.mockResolvedValue({ records: { mx: { type: "MX", name: domain, value: "mail.pool.test", priority: 10 } } });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.verifySender.mockResolvedValue({ ...sender, state: "verifying", checkedAt: new Date().toISOString(), records: [
    { type: "CNAME", name: "key._domainkey." + domain, value: "key.dkim.provider.test", status: "pending" },
    { type: "MX", name: "bounce." + domain, value: "20 feedback.provider.test", status: "pending" },
  ] });
  await renderView("tab=dns&serviceId=" + serviceId + "&domain=" + domain);
  expect(container.textContent).toContain("mail.pool.test");
  const list = container.querySelector('ul[aria-label="DNS records"]')!;
  expect(list.children).toHaveLength(2);
  expect(list.textContent).toContain("mail.pool.test");
  expect(list.textContent).toContain("verify=workspace");
  h.scanDns.mockResolvedValue({ domain, checks: [{ key: "mx", status: "pass", message: "MX is published." }] });
  await act(async () => buttonNamed("Verify DNS records").click());
  expect(h.scanDns).toHaveBeenCalledTimes(2);
  expect(h.scanDns).toHaveBeenLastCalledWith(serviceId, domain);
  expect(container.textContent).toContain("MX is published.");
  expect(list.children).toHaveLength(3);
  expect(list.textContent).toContain("key.dkim.provider.test");
  expect(list.textContent).toContain("feedback.provider.test");
  expect(list.textContent).toContain("For bounces only");
  expect(h.deliverability).not.toHaveBeenCalled();
  expect(list.textContent).toContain("priority 20");
  expect(h.connectDomain).not.toHaveBeenCalled();
});

it("reviews and applies one set of inbox and sending records, then hides provider setup once both are verified", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.pool.test" };
  const domain = "studio.test";
  const record = { type: "CNAME", name: "key._domainkey." + domain, value: "key.provider.test", status: "verified" };
  const sender = { id: "studio", domain, state: "ready", ownership: "verified", records: [record] };
  h.summary.mockResolvedValue({ plan: "team", service, sendingConfigured: true });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true, mailboxes: 2 }] });
  h.mailboxDns.mockResolvedValue({ records: { mx: { type: "MX", name: domain, value: service.hostname, priority: 10 } } });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.verifySender.mockResolvedValue(sender);
  h.scanDns.mockResolvedValueOnce({ checks: [{ key: "mx", status: "warn" }] })
    .mockResolvedValue({ checks: [{ key: "mx", status: "pass", message: "MX is published." }] });
  h.inboxDnsPlan.mockResolvedValue({ data: {
    status: "matched", credentialId: "cred_1", planId: "review_both", zoneName: domain, provider: "cloudflare",
    records: [{ name: domain, type: "MX", desired: service.hostname, priority: 10, action: "create" },
      { name: record.name, type: record.type, desired: record.value, action: "in-sync" }],
  } });
  h.inboxDnsApply.mockResolvedValue({ data: { provisioned: true, records: [] } });
  await renderView("tab=domains&serviceId=" + service.id);
  const dnsLink = container.querySelector<HTMLAnchorElement>('a[href*="tab=dns"]')!;
  expect(dnsLink.search).toContain("domain=" + domain);
  expect(h.pendingDns).not.toHaveBeenCalled();
  await renderView(dnsLink.search.slice(1));
  expect(container.querySelectorAll('ul[aria-label="DNS records"] li')).toHaveLength(2);
  await chooseDnsMethod(container);
  expect(container.querySelector('button[aria-label="DNS records"]')).toBeNull();
  const input = { domain, stage: "receiving", senderId: sender.id };
  expect(h.inboxDnsPlan).toHaveBeenCalledExactlyOnceWith(service.id, input, "cred_1");
  expect(h.senderDnsPlan).not.toHaveBeenCalled();
  expect(h.mailboxPlan).not.toHaveBeenCalled();
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Auto-configure DNS").click());
  expect(h.inboxDnsApply).toHaveBeenCalledExactlyOnceWith(service.id, input, "review_both");
  expect(h.acknowledgeDns).toHaveBeenCalledExactlyOnceWith(service.id, domain);
  await act(async () => buttonNamed("Verify DNS records").click());
  expect(container.querySelector('input[type="radio"]')).toBeNull();
  expect(container.textContent).toContain("All records in place");
  expect(container.textContent).toContain(record.value);
  expect(container.textContent).toContain(service.hostname);
  expect(container.textContent).toContain("Copy all");
});

it("keeps incoming MX out of the automatic change until a mailbox exists", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.pool.test" };
  const domain = "studio.test";
  const sender = { id: "studio", domain, state: "pending_dns", records: [
    { type: "TXT", name: "_oblien-mail." + domain, value: "verify=workspace", status: "pending" },
  ] };
  h.summary.mockResolvedValue({ plan: "team", service, sendingConfigured: true });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true, mailboxes: 0 }] });
  h.mailboxDns.mockResolvedValue({ records: { mx: { type: "MX", name: domain, value: service.hostname, priority: 10 } } });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.senderDnsPlan.mockResolvedValue({ data: { status: "none", records: [] } });
  await renderView("tab=dns&serviceId=" + service.id + "&domain=" + domain);
  expect(container.textContent).toContain("Publish the MX after");
  await chooseDnsMethod(container);
  expect(h.senderDnsPlan).toHaveBeenCalledExactlyOnceWith(sender.id, "cred_1");
  expect(h.mailboxPlan).not.toHaveBeenCalled();
  expect(h.inboxDnsPlan).not.toHaveBeenCalled();
});

it("publishes the self-hosted install records without automatically resuming installation", async () => {
  const resume = vi.fn();
  const mx = { type: "MX", name: "team.test", value: "mail.team.test", priority: 10 };
  h.mailboxPlan.mockResolvedValueOnce({ data: {
    status: "matched", credentialId: "cred_1", planId: "setup-plan", zoneName: mx.name, provider: "cloudflare",
    records: [{ type: mx.type, name: mx.name, desired: mx.value, priority: mx.priority, action: "create" }],
  } }).mockResolvedValue({ data: { status: "none", records: [] } });
  h.mailboxApply.mockResolvedValue({ data: { provisioned: true, records: [] } });
  await act(async () => root.render(
    <PlatformProvider selfHosted deployMode="selfhosted" authMode="local">
      <I18nProvider><ModalProvider>
        <DnsHoldBanner serverId="srv_mail" domain={mx.name} records={{ mx }} onAcknowledge={resume}
          acknowledging={false} resumeStep={7} />
      </ModalProvider></I18nProvider>
    </PlatformProvider>,
  ));
  expect(container.textContent).toContain(mx.value);
  expect(h.mailboxPlan).not.toHaveBeenCalled();
  await chooseDnsMethod(container);
  expect(h.mailboxPlan).toHaveBeenCalledExactlyOnceWith("srv_mail", mx.name, "cred_1");
  expect(h.mailboxApply).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Auto-configure DNS").click());
  expect(h.mailboxApply).toHaveBeenCalledExactlyOnceWith("srv_mail", mx.name, "setup-plan");
  expect(resume).not.toHaveBeenCalled();
  await act(async () => buttonNamed("I've set the records - continue").click());
  expect(resume).toHaveBeenCalledTimes(1);
});

it("keeps a Cloudflare conflict copyable through a partial apply and checks again without another write", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.pool.test" };
  const domain = "studio.test";
  const mx = { name: domain, type: "MX", priority: 10, desired: service.hostname };
  const txt = { name: domain, type: "TXT", desired: "v=spf1 mx ~all" };
  const plan = { status: "matched", credentialId: "cred_1", zoneName: domain, provider: "cloudflare" };
  h.summary.mockResolvedValue({ plan: "team", service });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true, mailboxes: 1 }] });
  h.mailboxDns.mockResolvedValue({ records: { mx: { ...mx, value: service.hostname } } });
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.mailboxPlan.mockResolvedValueOnce({ data: { ...plan, planId: "mixed", records: [
    { ...mx, action: "create" },
    { ...txt, action: "conflict", current: "v=spf1 -all" },
  ] } }).mockResolvedValueOnce({ data: { ...plan, planId: "checked", records: [
    { ...mx, action: "in-sync" }, { ...txt, action: "in-sync" },
  ] } });
  h.mailboxApply.mockResolvedValueOnce({ data: { provisioned: false, records: [
    { name: domain, type: "MX", action: "create", outcome: "applied" },
    { name: domain, type: "TXT", action: "conflict", outcome: "failed" },
  ] } });
  await renderView("tab=dns&serviceId=" + service.id + "&domain=" + domain);
  await chooseDnsMethod(container);
  expect(h.mailboxApply).not.toHaveBeenCalled();
  expect(container.textContent).toContain("v=spf1 -all");
  await act(async () => buttonNamed("Apply other changes").click());
  expect(h.mailboxApply).toHaveBeenCalledExactlyOnceWith(service.id, domain, "mixed");
  expect(container.textContent).toContain("Applied");
  expect(container.textContent).toContain("Conflict");
  expect(container.textContent).not.toContain("Apply other changes");
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(undefined);
  try {
    await act(async () => container.querySelector<HTMLElement>('button[aria-label="Copy · Required value"]')!.click());
    expect(copy).toHaveBeenCalledWith(txt.desired);
  } finally {
    copy.mockRestore();
  }
  await act(async () => buttonNamed("Check again").click());
  expect(h.mailboxPlan).toHaveBeenCalledTimes(2);
  expect(h.mailboxApply).toHaveBeenCalledTimes(1);
  expect(container.textContent).not.toContain("Conflict");
  expect(container.textContent).toContain("All records in place");
  expect(container.querySelector("details:has(summary)")?.hasAttribute("open")).toBe(false);
});

it("discards late DNS previews when changing providers and only applies the selected account’s review", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.pool.test" };
  const domain = "studio.test";
  h.summary.mockResolvedValue({ plan: "included", service });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true, mailboxes: 1 }] });
  h.mailboxDns.mockResolvedValue({ records: { mx: { type: "MX", name: domain, value: service.hostname, priority: 10 } } });
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.dnsConnections.mockResolvedValue({ data: [
    { id: "cred_aws", provider: "aws-compute", name: "Team AWS", status: "active" },
  ] });
  const review = (credentialId: string) => ({ data: {
    status: "matched", credentialId, planId: "review_" + credentialId, zoneName: domain,
    provider: credentialId === "cred_aws" ? "aws" : "cloudflare",
    records: [{ type: "MX", name: domain, priority: 10, desired: service.hostname, action: "create" }],
  } });
  let resolveCloudflare!: (value: ReturnType<typeof review>) => void;
  h.mailboxPlan.mockImplementationOnce(() => new Promise(resolve => { resolveCloudflare = resolve; }))
    .mockResolvedValueOnce(review("cred_1")) // a mismatched response cannot enable Apply
    .mockResolvedValueOnce(review("cred_aws"))
    .mockResolvedValue({ data: { status: "none", records: [] } });
  let finish!: () => void;
  h.mailboxApply.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { provisioned: true, records: [] } });
  }));
  await renderView("tab=dns&serviceId=" + service.id + "&domain=" + domain);
  expect(h.mailboxPlan).not.toHaveBeenCalled();
  await chooseDnsMethod(container);
  expect(h.mailboxPlan).toHaveBeenCalledWith(service.id, domain, "cred_1");
  await chooseDnsMethod(container, "cred_aws");
  expect(h.mailboxPlan).toHaveBeenCalledWith(service.id, domain, "cred_aws");
  expect(container.textContent).not.toContain("Auto-configure DNS");
  await chooseDnsMethod(container, "manual");
  await chooseDnsMethod(container, "cred_aws");
  await act(async () => resolveCloudflare(review("cred_1")));
  expect(container.textContent).toContain("priority 10");
  await act(async () => buttonNamed("Auto-configure DNS").click());
  expect(h.mailboxApply).toHaveBeenCalledExactlyOnceWith(service.id, domain, "review_cred_aws");
  const choices = container.querySelector<HTMLInputElement>('input[value="manual"]')!.closest("fieldset")!;
  expect(choices.disabled).toBe(true);
  await act(async () => finish());
  expect(choices.disabled).toBe(false);
});

it("uses an existing mailbox hostname from Domains and Sending without re-entering it", async () => {
  const serviceId = "managed-mail-shared";
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: false, service: { id: serviceId, placement: "standard" } });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "studio.test", active: true }] });
  h.connectDomain.mockResolvedValue({ id: "studio" });
  for (const tab of ["domains", "sending"]) {
    await renderView("tab=" + tab + "&serviceId=" + serviceId);
    expect(container.textContent).toContain("studio.test");
    await act(async () => buttonNamed("Set up sending").click());
    expect(h.connectDomain).toHaveBeenLastCalledWith("studio.test");
    expect(h.navigate).toHaveBeenLastCalledWith("/emails?tab=sending&serviceId=" + serviceId + "&senderId=studio", { scroll: false });
  }
  expect(h.addMailboxDomain).not.toHaveBeenCalled();
});

it("adds inboxes to an existing sender and links to the same domain’s receiving records", async () => {
  const serviceId = "managed-mail-shared";
  const domain = "studio.test";
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, service: { id: serviceId, placement: "standard" } });
  h.sender.mockResolvedValue({ id: "studio", domain, state: "ready", records: [] });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  h.addMailboxDomain.mockResolvedValue({ domain: { domain } });
  await renderView("tab=sending&serviceId=" + serviceId + "&senderId=studio");
  await enterDomainSetup("Add inboxes for this domain");
  expect(domainSetup().textContent).toContain("Ownership verified");
  expect(domainSetup().textContent).not.toContain("_openship-mail");
  await act(async () => [...domainSetup().querySelectorAll("button")].find(b => b.textContent?.trim() === "Back")!.click());
  const input = document.querySelector<HTMLInputElement>('form input[placeholder="acme.com"]')!;
  expect(input.readOnly).toBe(true);
  expect(input.value).toBe(domain);
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain, active: true }] });
  await submitDomainStep();
  await submitDomainStep();
  expect(h.addMailboxDomain).toHaveBeenCalledExactlyOnceWith(serviceId, expect.objectContaining({ domain, senderId: "studio" }));
  expect(h.connectDomain).not.toHaveBeenCalled();
  expect(h.replace).toHaveBeenCalledWith("?tab=dns&serviceId=" + serviceId + "&domain=studio.test", { scroll: false });
});

it("reviews a sender-only domain inside a running mailbox plan without falling back to another inbox", async () => {
  const serviceId = "managed-mail-live";
  const sender = { id: "notify", domain: "notify.example.test", state: "verifying",
    records: [{ type: "CNAME", name: "dk._domainkey.notify.example.test", value: "dk.provider.test", status: "pending" }] };
  h.summary.mockResolvedValue({ plan: "team", service: { id: serviceId, placement: "standard" }, sendingConfigured: true });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "inbox.example.test" }] });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  await renderView("serviceId=" + serviceId + "&tab=dns&domain=" + sender.domain);
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Domains");
  expect(container.textContent).toContain(sender.records[0].value);
  expect(h.mailboxDns).not.toHaveBeenCalled();
  expect(h.scanDns).not.toHaveBeenCalled();
  expect(h.replace).not.toHaveBeenCalled();
});

it("manages a Cloud mailbox on the selected service, with a password-only update and confirmed deletion", async () => {
  const id = "managed-mail-test";
  const username = "sam@team.test";
  h.summary.mockResolvedValue({
    plan: "team",
    service: {
      id,
      placement: "standard",
      hostname: "mail.worker.test",
      webmailUrl: "https://webmail.worker.test",
    },
  });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "team.test" }] });
  h.mailboxes.mockResolvedValue({
    mailboxes: [{ username, domain: "team.test", name: "Sam", quotaMB: 2048, active: true }],
  });
  await renderView("tab=mailboxes");
  expect(h.mailboxes).toHaveBeenCalledWith(id, "team.test");
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === label,
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  await click("Manage");
  await click("Change password");
  let form = document.querySelector("form")!;
  expect(form.textContent).toContain(username);
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  await click("Generate");
  const field = form.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
  const generated = field.value;
  expect(generated).toHaveLength(24);
  expect(field.type).toBe("text");
  await act(async () => form.querySelector<HTMLButtonElement>('button[aria-label="Hide password"]')!.click());
  expect(field.type).toBe("password");
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(undefined);
  try {
    await act(async () => form.querySelector<HTMLButtonElement>('button[aria-label="Copy password"]')!.click());
    expect(copy).toHaveBeenCalledWith(generated);
    expect(h.updateMailbox).not.toHaveBeenCalled();
  } finally {
    copy.mockRestore();
  }
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(h.updateMailbox).toHaveBeenCalledExactlyOnceWith(id, username, { password: generated });
  await click("Manage");
  await click("Delete");
  expect(h.removeMailbox).not.toHaveBeenCalled();
  form = document.querySelector("form")!;
  expect(form.textContent).toContain(username);
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(h.removeMailbox).toHaveBeenCalledExactlyOnceWith(id, username);
  expect(h.purgeMailbox).not.toHaveBeenCalled();
});

it("identifies a read-only worker before offering mailbox writes", async () => {
  h.summary.mockResolvedValue({
    plan: "team",
    service: {
      id: "managed-mail-sample",
      placement: "standard",
      hostname: "mail.sample.test",
      webmailUrl: "https://webmail.sample.test",
    },
  });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "sample.test" }] });
  h.mailboxes.mockResolvedValue({
    readOnly: true,
    mailboxes: [
      {
        username: "sam@sample.test",
        domain: "sample.test",
        name: "Sam",
        quotaMB: 2048,
        active: true,
      },
    ],
  });
  await renderView("tab=mailboxes");
  expect(container.textContent).toContain("This mail server is read-only.");
  expect(buttonNamed("Add mailbox").disabled).toBe(true);
  await act(async () => buttonNamed("Manage").click());
  for (const label of ["Change password", "Edit", "Delete"])
    expect(buttonNamed(label).disabled).toBe(true);
  expect(h.updateMailbox).not.toHaveBeenCalled();
  expect(h.removeMailbox).not.toHaveBeenCalled();
});

it("offers access or pricing without loading checkout or VM inventory for a new organization", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null, hostingAvailable: false });
  await renderView();
  expect(container.querySelector('a[href="/billing/plans?product=email"]')?.textContent).toContain(
    "View email plans",
  );
  expect(container.querySelector('a[href="/emails?mailView=connect"]')?.textContent).toContain(
    "Connect your mail server",
  );
  expect(h.catalog).not.toHaveBeenCalled();
  expect(h.destinations).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Shared hosting");
  await renderView("mailPlan=solo");
  expect(
    container.querySelector('a[href="/billing/plans?product=email&mailPlan=solo"]'),
  ).not.toBeNull();
  expect(h.checkout).not.toHaveBeenCalled();
});
it("offers instance administration before external IMAP and validates the destination", async () => {
  await renderView("mailView=connect");
  const form = container.querySelector("form")!;
  expect(form.textContent).toContain("OpenShip Mail server");
  await act(async () =>
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Enter the address");
  expect(container.querySelector('a[href="/apps/new/webmail"]')?.textContent).toContain("IMAP");
  expect(h.registry).not.toHaveBeenCalled();
});
it("opens a send-only plan on Sending and previews an inbox under Mailboxes", async () => {
  h.summary.mockResolvedValue({ plan: "solo", mailboxPlan: null, service: null });
  await renderView();
  expect(container.querySelector('input[aria-label="Sender domain"]')).not.toBeNull();
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Sending");
  const mailboxes = container.querySelector<HTMLAnchorElement>('a[href="?tab=mailboxes"]')!;
  expect(mailboxes.textContent).toBe("Mailboxes");
  await renderView(mailboxes.search.slice(1));
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Mailboxes");
  expect(container.querySelector('img[alt="Preview of the OpenShip Mail inbox"]')).not.toBeNull();
  expect(container.querySelector('a[href="/billing/plans?product=email&mailProduct=mailboxes"]')?.textContent).toBe("View mailbox plans");
  expect(h.mailboxes).not.toHaveBeenCalled();
  expect(h.stats).not.toHaveBeenCalled();
  expect(h.destinations).not.toHaveBeenCalled();
  expect(h.activate).not.toHaveBeenCalled();
});

it("offers activation when a sender already has mailbox coverage", async () => {
  h.summary.mockResolvedValue({ plan: "team", product: "sending", mailboxPlan: "included", service: null, hostingAvailable: true });
  await renderView("tab=mailboxes");
  expect(buttonNamed("Activate mailboxes")).toBeTruthy();
  expect(container.textContent).not.toContain("View mailbox plans");
});

it("opens the funded inbox from a dedicated-only deep link while billing is unavailable", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null, billingUnavailable: true, services: [
    { id: "unpaid", placement: "dedicated", plan: "team", pendingCheckout: true },
    { id: "ready", placement: "dedicated", plan: "solo", pendingCheckout: false },
  ] });
  await renderView("mailView=sending&senderId=sender-one");
  expect(h.replace).toHaveBeenCalledWith("/emails?mailView=sending&senderId=sender-one&serviceId=ready");
  expect(container.textContent).not.toContain("View email plans");
});

it("shows dedicated inbox DNS before offering the connected provider and defers MX until verified", async () => {
  const id = "managed-mail-dedicated";
  const service = { id, placement: "dedicated", provisioning: "install", customerDns: { ipv6: "2001:db8::7" } };
  h.summary.mockResolvedValue({ product: "dedicated", plan: "business", service });
  h.inboxDnsPlan.mockResolvedValue({ data: { status: "none", records: [] } });
  await renderView("serviceId=" + id);
  expect(container.textContent).toContain("Webmail gets an OpenShip address");
  expect(container.textContent).not.toContain("Manage webmail address");
  await openInboxSetup();
  const input = container.querySelector<HTMLInputElement>('input[name="domain"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "example.org");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => buttonNamed("Review DNS records").click());
  expect(container.textContent).toContain("_openship-mail.example.org");
  expect(container.textContent).toContain("2001:db8::7");
  expect(container.textContent).toContain("Publish the MX after");
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
  expect(h.inboxDnsPlan).not.toHaveBeenCalled();
  await chooseDnsMethod(container);
  expect(h.inboxDnsPlan).toHaveBeenCalledWith(id, { domain: "example.org", stage: "setup" }, "cred_1");
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
  h.summary.mockResolvedValue({ product: "dedicated", plan: "business", service: {
    ...service, webmailProjectId: "customer-app", customerDns: { ...service.customerDns, domain: "example.org" },
  } });
  await act(async () => buttonNamed("Verify and set up mail").click());
  expect(h.configureInboxDomain).toHaveBeenCalledWith(id, "example.org");
  expect(h.replace).toHaveBeenCalledWith("/emails?serviceId=" + id + "&tab=dns&domain=example.org", { scroll: false });
  await renderView("serviceId=" + id + "&tab=dns&domain=example.org");
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Domains");
  expect(container.textContent).toContain("MX");
  expect(container.textContent).toContain("mail.example.org");
  expect(container.querySelector('a[href="/projects/customer-app/overview"]')?.textContent).toBe("Manage mail app");
  expect(h.replace.mock.calls.some(([url]) => url.startsWith("/projects/"))).toBe(false);
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
});

it("uses the dedicated inbox draft across tabs and keeps provider activation separate from DNS failure", async () => {
  const id = "managed-mail-business";
  const draft = "private.example.test";
  const previous = "mail.example.test";
  const records = ["one", "two", "three"].map(key => ({
    name: key + "._domainkey." + draft, type: "CNAME", value: key + ".dkim.example.test", status: "verified",
  }));
  const sender = { id: "current", domain: draft, state: "verifying", records };
  const older = { id: "previous", domain: previous, state: "pending_dns", records: [] };
  h.summary.mockResolvedValue({ plan: "business", product: "dedicated", sendingConfigured: true, service: {
    id, placement: "dedicated", provisioning: "network", customerDns: { ipv6: "2001:db8::7" },
    webmailSetup: { inboxDomainDraft: draft, inboxSenderId: sender.id },
  } });
  h.sendingDomains.mockResolvedValue({ data: [older, sender] });
  h.sender.mockImplementation(async (key: string) => key === sender.id ? sender : older);
  h.verifySender.mockResolvedValue(sender);
  await renderView("tab=sending&serviceId=" + id);
  expect(h.sender).toHaveBeenCalledExactlyOnceWith("current");
  expect(container.textContent).not.toContain(previous);
  expect(container.textContent).not.toContain(records[0].value);
  const review = [...container.querySelectorAll("a")].find(link => link.textContent === "Review DNS records")!;
  expect(review.search).toContain("serviceId=" + id);
  await renderView(review.search.slice(1) + "&senderId=previous");
  expect(domainSetup().querySelector("header bdi")?.textContent).toBe(draft);
  for (const record of records) expect(domainSetup().textContent).toContain(record.name);
  expect(domainSetup().textContent).toContain("2001:db8::7");
  expect(domainSetup().textContent).toContain("mail." + draft);
  await submitDomainStep();
  expect(h.verifySender).toHaveBeenCalledExactlyOnceWith(sender.id);
  expect(domainSetup().querySelector('[role="alert"]')).toBeNull();
  expect(domainSetup().textContent).toContain("DNS records confirmed");
  expect(h.configureInboxDomain).not.toHaveBeenCalled();
  h.verifySender.mockResolvedValue({ ...sender, state: "ready" });
  h.configureInboxDomain.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_DNS_ADDRESS_PENDING" }))
    .mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_HOST_CONFLICT", error: "This mail host is already assigned." }));
  await submitDomainStep();
  expect(domainSetup().querySelector('[role="alert"]')).toBeNull();
  expect(domainSetup().querySelector('[role="status"]')?.textContent).toContain("AAAA mail." + draft);
  await submitDomainStep();
  expect(domainSetup().querySelector('[role="alert"]')?.textContent).toBe("This mail host is already assigned.");
  expect(domainSetup().textContent).not.toContain("Awaiting confirmation · AAAA");
  const sending = [...container.querySelectorAll("a")].find(link => link.textContent === "Sending")!;
  expect(sending.search).not.toContain("senderId");
  await renderView(sending.search.slice(1));
  expect(container.textContent).toContain(draft);
  await renderView("tab=sending&serviceId=" + id + "&senderId=previous");
  expect(container.textContent).toContain(previous);
  expect(container.textContent).not.toContain(draft);
});

it("shows a deployed client and a blocked installer separately inside the dedicated App", async () => {
  const id = "paid-business";
  h.summary.mockResolvedValue({ plan: "business", product: "dedicated", service: {
    id, placement: "dedicated", provisioning: "network", webmailProjectId: "customer-app",
    webmailSetup: { address: { mode: "custom", customDomain: "webmail.studio.test" },
      runtime: { webmail: "running", engine: "access_denied" } },
  } });
  await act(async () => root.render(<PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud">
    <I18nProvider><ModalProvider><DedicatedMailAppStatus projectId="customer-app" serviceId={id} /></ModalProvider></I18nProvider>
  </PlatformProvider>));
  expect(container.querySelector("dl")?.textContent).toContain("Webmail AppRunning");
  expect(container.querySelector("dl")?.textContent).toContain("Mail engineInstaller access denied");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("OpenShip");
  expect(container.querySelector('a[href="/projects/customer-app/deployments"]')).toBeTruthy();
  expect(container.querySelector('a[href="https://webmail.studio.test"]')).toBeNull();
  expect(container.textContent).not.toContain("Add mailbox domain");
});

it.each([true, false])("keeps a dedicated plan and its mail tabs under Emails (provisioning %s)", async provisioning => {
  const id = "managed-mail-private";
  const service = { id, webmailProjectId: "customer-app", placement: "dedicated", ...(provisioning
    ? { provisioning: "network", webmailSetup: { runtime: { webmail: "running", engine: "access_denied" }, address: { mode: "free", domain: "studio" } } }
    : { hostname: "mail.studio.test", webmailUrl: "https://webmail.studio.test" }) };
  h.summary.mockResolvedValue({ plan: "business", product: "dedicated", service, sendingConfigured: true,
    limits: { domains: 100, mailboxes: null, storageMB: 204800, recipients: 75000 } });
  await renderView("serviceId=" + id);
  expect(container.textContent).toContain("200 GB");
  for (const [tab, label] of [["overview", "Overview"], ["mailboxes", "Mailboxes"], ["domains", "Domains"], ["sending", "Sending"]]) {
    const link = container.querySelector<HTMLAnchorElement>('a[href*="tab=' + tab + '"]')!;
    expect(new URLSearchParams(link.search).get("serviceId")).toBe(id);
    await renderView(link.search.slice(1));
    expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe(label);
    expect(container.querySelector('a[href="/projects/customer-app/overview"]')?.textContent).toBe("Manage mail app");
  }
  expect(h.replace.mock.calls.some(([url]) => url.startsWith("/projects/"))).toBe(false);
  expect(h.stats.mock.calls).toEqual(provisioning ? [] : [[id, { inbox: true }]]);
});

it("resumes the selected checkout and recovers from a failed provisioning refresh", async () => {
  vi.useFakeTimers();
  try {
    const service = { id: "dedicated-order", placement: "dedicated" };
    h.summary.mockResolvedValueOnce({ plan: null, service: { ...service, provisioning: "payment" } })
      .mockRejectedValueOnce(new Error("Temporary network failure"))
      .mockRejectedValueOnce(new Error("Still offline"))
      .mockResolvedValue({ plan: null, service: { ...service, provisioning: "vm" } });
    await renderView("serviceId=dedicated-order");
    h.order.mockRejectedValueOnce(new Error("Checkout unavailable"));
    await act(async () => buttonNamed("Resume checkout")!.click());
    expect(h.order).toHaveBeenCalledExactlyOnceWith(service.id, "resume");
    expect(container.textContent).toContain("Checkout unavailable");
    expect(h.checkout).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.textContent).toContain("Temporary network failure");
    await act(async () => buttonNamed("Retry")!.click());
    expect(container.textContent).toContain("Still offline");
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.textContent).toContain("Creating your private mail server");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("opens the existing dedicated service from the send-only Mailboxes tab", async () => {
  h.summary.mockResolvedValue({ plan: "team", product: "sending", mailboxPlan: null, service: null,
    services: [{ id: "host", placement: "dedicated", plan: "team" }] });
  await renderView("tab=mailboxes");
  expect(h.replace).toHaveBeenCalledWith("/emails?serviceId=host&tab=mailboxes");
  expect(container.textContent).not.toContain("View mailbox plans");
});

it("opens a pending sender's DNS records on return and shows the full ownership name", async () => {
  h.summary.mockResolvedValue({ plan: "team", service: null, sendingConfigured: true });
  const domain = "mail-test.example.test";
  const name = "_oblien-mail." + domain;
  h.sendingDomains.mockResolvedValue({ data: [{ id: "sender-test", domain, disabled: false, ownership: "pending" }] });
  h.sender.mockResolvedValue({ id: "sender-test", domain, state: "pending_dns", records: [{ type: "TXT", name, value: "verify=sample", status: "pending" }] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  await renderView("mailView=sending");
  expect(h.sender).toHaveBeenCalledExactlyOnceWith("sender-test");
  const review = [...container.querySelectorAll("a")].find(link => link.textContent === "Review DNS records")!;
  expect(review.search).toContain("domain=mail-test.example.test");
  expect(container.textContent).not.toContain("verify=sample");
  expect(container.querySelector('input[aria-label="Sender domain"]')).toBeNull();
  expect(container.querySelector('a[href*="senderView=list"]')).toBeNull();
  await act(async () => buttonNamed("Connect domain").click());
  expect(document.querySelector('[role="dialog"] input[aria-label="Sender domain"]')).not.toBeNull();
  await renderView(review.search.slice(1));
  expect(container.textContent).toContain(name);
  expect(container.textContent).toContain("verify=sample");
  expect(buttonNamed("Verify")).toBeTruthy();
  expect(container.querySelector('input[aria-label="Sender domain"]')).toBeNull();
});

it("opens the submitted domain among existing senders and waits for the customer to verify", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", sendingConfigured: true, service: null });
  const domain = "new.example.test";
  const sender = { id: "chosen", domain, state: "pending_dns",
    records: [{ type: "TXT", name: "_oblien-mail." + domain, value: "verify=chosen", status: "pending" }] };
  h.sendingDomains.mockResolvedValue({ data: [{ id: "other", domain: "other.example.test" }, { id: sender.id, domain }] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sender.mockResolvedValue(sender);
  h.verifySender.mockResolvedValue({ ...sender, state: "ready" });
  await renderView("mailView=sending&senderId=chosen");
  expect(h.sender).toHaveBeenCalledExactlyOnceWith("chosen");
  const review = [...container.querySelectorAll("a")].find(link => link.textContent === "Review DNS records")!;
  expect(container.textContent).not.toContain("verify=chosen");
  await renderView(review.search.slice(1));
  expect(container.textContent).toContain("verify=chosen");
  expect(container.textContent).not.toContain("other.example.test");
  expect(container.querySelector('input[aria-label="Sender domain"]')).toBeNull();
  expect(h.verifySender).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Verify").click());
  expect(h.verifySender).toHaveBeenCalledExactlyOnceWith("chosen");
  expect(container.textContent).toContain("Manage sending");
  expect(buttonNamed("Verify").closest("section")?.querySelector('[role="status"]')?.textContent).toContain("Ready to send");
});

it("keeps an older sender ready while its optional return path is reviewed, checked and activated", async () => {
  const domain = "studio.test", id = "studio", host = "bounce.studio.test";
  const sender = { id, domain, state: "ready", ownership: "verified", records: [
    { type: "CNAME", name: "key._domainkey." + domain, value: "key.provider.test", status: "verified" },
  ] };
  h.summary.mockResolvedValue({ plan: "team", service: null, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sender.mockResolvedValue(sender);
  const records = [
    { type: "MX", name: host, value: "15 feedback.provider.test.", status: "pending" },
    { type: "TXT", name: host, value: "v=spf1 include:provider.test ~all", status: "verified" },
  ];
  const dmarc = { name: "_dmarc." + domain, status: "published", suggestedValue: null };
  const path = { required: false, host, records, status: "pending_dns" };
  const checked = { ...path, status: "available", records: records.map(record => ({ ...record, status: "verified" })) };
  h.deliverability.mockResolvedValueOnce({ id, domain, dmarc, returnPath: path })
    .mockResolvedValueOnce({ id, domain, dmarc, returnPath: checked })
    .mockResolvedValue({ id, domain, dmarc, returnPath: { ...checked, status: "active" } });
  h.enableReturnPath.mockResolvedValue({ ...checked, status: "verifying" });
  h.returnPathDnsPlan.mockResolvedValue({ data: {
    status: "matched", credentialId: "cred_1", planId: "bounce_1", zoneName: domain, provider: "cloudflare",
    records: [{ name: host, type: "MX", desired: "feedback.provider.test", priority: 15, action: "create" }],
  } });
  h.returnPathDnsApply.mockResolvedValue({ data: { provisioned: true, records: [] } });
  await renderView("tab=sending&senderId=" + id);
  expect(h.deliverability).not.toHaveBeenCalled();
  await renderView("tab=dns&domain=" + domain);
  expect(h.deliverability).toHaveBeenCalledExactlyOnceWith(id);
  expect(container.textContent).toContain("Ready to send");
  expect(container.textContent).toContain(host);
  expect(container.textContent).toContain("feedback.provider.test");
  expect(container.textContent).toContain("priority 15");
  expect(container.textContent).toContain(records[1]!.value);
  expect(container.textContent).not.toContain("Enable return path");
  expect(h.returnPathDnsPlan).not.toHaveBeenCalled();
  await chooseDnsMethod(container);
  expect(h.returnPathDnsPlan).toHaveBeenCalledExactlyOnceWith(id, "cred_1");
  await act(async () => buttonNamed("Auto-configure DNS").click());
  expect(h.returnPathDnsApply).toHaveBeenCalledExactlyOnceWith(id, "bounce_1");
  expect(h.senderDnsApply).not.toHaveBeenCalled();
  expect(h.inboxDnsApply).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Check return path").click());
  expect(h.enableReturnPath).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Enable return path").click());
  expect(h.enableReturnPath).toHaveBeenCalledExactlyOnceWith(id);
  expect(container.textContent).toContain("Return path active");
  expect(container.textContent).not.toContain("Enable return path");
  expect(h.verifySender).not.toHaveBeenCalled();
});

it("keeps conflicting return paths and inherited DMARC policies out of DNS writes", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.pool.test" };
  const sender = { id: "sender", domain: "news.studio.test", state: "ready", records: [] };
  h.summary.mockResolvedValue({ plan: "team", service, sendingConfigured: true });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.deliverability.mockResolvedValue({ ...sender,
    dmarc: { name: "_dmarc.studio.test", status: "published", suggestedValue: null },
    returnPath: { host: "bounce.news.studio.test", required: false, status: "conflict", records: [] },
  });
  await renderView("tab=dns&serviceId=" + service.id + "&domain=" + sender.domain);
  expect(container.textContent).toContain("A different return path");
  expect(container.textContent).toContain("_dmarc.studio.test");
  expect(container.textContent).not.toContain("Enable return path");
  expect(container.querySelector('input[type="radio"]')).toBeNull();
  expect(h.returnPathDnsPlan).not.toHaveBeenCalled();
});

it("keeps required DNS in the main panel and suggests DMARC only for the selected sender", async () => {
  const domain = "news.studio.test", id = "news", host = "openship-bounce." + domain;
  const records = [
    { type: "MX", name: host, value: "10 feedback.provider.test", status: "verified" },
    { type: "TXT", name: host, value: "v=spf1 include:provider.test ~all", status: "verified" },
  ];
  const sender = { id, domain, state: "ready", ownership: "verified", records };
  h.summary.mockResolvedValue({ plan: "team", service: null, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.deliverability.mockResolvedValue({
    id, domain, dmarc: { name: "_dmarc." + domain, status: "missing", suggestedValue: "v=DMARC1; p=none" },
    returnPath: { host, required: true, status: "active", records },
  });
  await renderView("tab=dns&domain=" + domain);
  expect(container.textContent).toContain("_dmarc." + domain);
  expect(container.textContent).toContain("v=DMARC1; p=none");
  expect(container.textContent?.match(/feedback[.]provider[.]test/g)).toHaveLength(2); // desktop and mobile table cells
  expect(container.textContent).not.toContain("Optional return path");
  expect(h.returnPathDnsPlan).not.toHaveBeenCalled();
  expect(h.enableReturnPath).not.toHaveBeenCalled();
});

it("creates an OpenShip domain API key and copies its masked secret once", async () => {
  h.summary.mockResolvedValue({ plan: "team", service: null, sendingConfigured: true });
  const domain = { id: "d1", domain: "notify.test", state: "ready", records: [] };
  const credential = { id: "new", key: "opsh_send_example_fixture" };
  const other = { id: "k2", domainId: "d2", name: "Second domain", prefix: "prefix2" };
  const key = { id: "new", domainId: "d1", name: "App key", prefix: "prefix1", createdAt: "2026-11-24T12:00:00Z", lastUsedAt: null };
  h.sendingDomains.mockResolvedValue({ data: [domain] });
  h.sender.mockResolvedValue(domain);
  h.sendingKeys.mockResolvedValueOnce({ data: [other] })
    .mockResolvedValueOnce({ data: [other, key] })
    .mockResolvedValue({ data: [other] });
  h.issueKey.mockResolvedValue(credential);
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(undefined);
  try {
    await renderView("tab=sending&senderId=d1");
    const card = container.querySelector('section[aria-label="API keys"]')!;
    expect(card.textContent).toContain("OpenShip Mail API");
    expect(card.textContent).not.toContain(other.name);
    const guide = container.querySelector('aside[aria-label="Send from your app"]')!;
    expect(guide.querySelector('a[href$="/docs/api/mail#sdk-example"]')?.textContent).toBe("SDK example");
    expect(guide.querySelector('a[href$="/docs/api/mail#send-email"]')?.textContent).toBe("API reference");
    expect(card.textContent).toContain("No API keys yet");
    await act(async () => guide.querySelector<HTMLButtonElement>('button[aria-label="Copy endpoint URL"]')!.click());
    expect(copy).toHaveBeenLastCalledWith("https://api.cloud.example.test/api/mail/send");
    expect(guide.querySelector("pre:not([hidden])")).toBeNull();
    for (const label of ["Copy SDK", "Copy skill"]) {
      await act(async () => guide.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
      const example = String(copy.mock.calls.at(-1)?.[0]);
      expect(example).toContain('from "openship/client"');
      expect(example).toContain('baseUrl: "https://api.cloud.example.test"');
      expect(example).toContain("process.env.OPENSHIP_MAIL_API_KEY");
      expect(example).toContain("await client.mail.send(");
      expect(example).toContain("hello@notify.test");
      expect(example).not.toContain(credential.key);
      if (label === "Copy skill") expect(example).toMatch(/^---\nname: openship-mail\ndescription:/);
    }
    await act(async () => buttonNamed("cURL example", guide).click());
    await act(async () => guide.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!.click());
    const request = String(copy.mock.calls.at(-1)?.[0]);
    expect(guide.querySelector("pre:not([hidden])")?.textContent).toBe(request);
    expect(request).toMatch(/^curl https:\/\/api\.cloud\.example\.test\/api\/mail\/send /);
    expect(request).toContain("hello@notify.test");
    expect(request).toContain('"fromName": "Acme"');
    expect(request).toContain("$OPENSHIP_MAIL_API_KEY");
    expect(request).not.toContain(credential.key);
    await act(async () => buttonNamed("Create API key").click());
    expect(h.issueKey).toHaveBeenCalledExactlyOnceWith(domain.id);
    const dialog = document.querySelector('section[aria-label="API key created"]')!;
    expect(dialog.textContent).not.toContain("Namespace");
    expect(document.body.textContent).not.toContain(credential.key);
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Copy · API key"]')!.click());
    expect(copy).toHaveBeenCalledWith(credential.key);
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Show · API key"]')!.click());
    expect(dialog.textContent).toContain(credential.key);
    await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent === "Done")!.click());
    expect(document.body.textContent).not.toContain(credential.key);
    expect(card.textContent).not.toContain("Namespace");
    expect(card.textContent).toContain(key.prefix);
    expect(card.textContent).toContain("Nov 24, 2026");
    expect(card.textContent).toContain("Never");
    await act(async () => card.querySelector<HTMLButtonElement>('button[aria-label="Actions for prefix1"]')!.click());
    await act(async () => buttonNamed("Revoke").click());
    expect(h.revokeKey).toHaveBeenCalledExactlyOnceWith(key.id);
    expect(card.textContent).not.toContain(key.prefix);
  } finally {
    copy.mockRestore();
  }
});

it("shows a repeat check in progress, inline errors on failure, and the provider result even while DKIM stays pending", async () => {
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, service: null });
  const domain = "mail-test.example.test";
  const sender = { id: "dkim", domain, state: "verifying", reason: null, checkedAt: "2026-11-25T19:34:18.000Z",
    records: ["verified", "pending", "lookup_error"].map((status, i) => ({
      type: "CNAME", name: `s${i}._domainkey.${domain}`, value: `s${i}.example.test`, status,
    })),
  };
  h.sendingDomains.mockResolvedValue({ data: [{ id: sender.id, domain, ownership: "verified" }] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sender.mockResolvedValueOnce(sender);
  let complete!: (result: typeof sender) => void;
  h.verifySender.mockRejectedValueOnce(new Error("Verification temporarily unavailable"))
    .mockImplementationOnce(() => new Promise<typeof sender>(resolve => { complete = resolve; }));
  await renderView("tab=dns&domain=" + domain);
  const verify = buttonNamed("Verify");
  const section = verify.closest("section")!;
  const feedback = section.querySelector('[role="status"]')!;
  expect(section.textContent).toContain("DNS lookup failed");
  expect(section.textContent).toContain("Awaiting confirmation");
  expect(section.textContent).toContain("Verified");
  await act(async () => verify.click());
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("Verification temporarily unavailable");
  await act(async () => verify.click());
  expect(verify.disabled).toBe(true);
  expect(feedback.textContent).toContain("Checking DNS");
  expect(section.querySelector('[role="alert"]')).toBeNull();
  await act(async () => complete(sender));
  expect(verify.disabled).toBe(false);
  expect(feedback.textContent).toContain("1 of 3 DNS records confirmed");
  expect(feedback.querySelector("time")?.dateTime).toBe(sender.checkedAt);
  expect(h.verifySender).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Create API key");
});

it("refreshes only the selected sender and shows pending records without their values", async () => {
  vi.useFakeTimers();
  try {
    const sender = { id: "studio", domain: "studio.test", state: "ready", checkedAt: "2026-12-22T12:00:00Z", records: [] };
    const pending = { ...sender, state: "verifying", records: [
      { type: "CNAME", name: "key._domainkey.studio.test", value: "private-cname", status: "lookup_error" },
      { type: "TXT", name: "proof.studio.test", value: "private-proof", status: "verified" },
    ] };
    h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, service: null });
    h.sendingDomains.mockResolvedValue({ data: [sender, { id: "other", domain: "other.test" }] });
    h.sendingKeys.mockResolvedValue({ data: [] });
    h.sender.mockResolvedValueOnce(sender).mockResolvedValueOnce(pending).mockRejectedValueOnce(new Error("Provider unavailable"));
    await renderView("tab=sending&senderId=studio");
    expect(container.textContent).toContain("Ready to send");
    expect(container.textContent).toContain("Last checked");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(h.sender.mock.calls).toEqual([["studio"], ["studio"]]);
    expect(h.verifySender).not.toHaveBeenCalled();
    expect(container.textContent).toContain("DNS lookup failed");
    expect(container.textContent).toContain("CNAME");
    expect(container.textContent).toContain("key._domainkey.studio.test");
    expect(container.textContent).not.toContain("proof.studio.test");
    expect(container.textContent).not.toContain("private-cname");
    expect(container.textContent).not.toContain("Create API key");
    h.verifySender.mockResolvedValueOnce(sender);
    await act(async () => buttonNamed("Verify").click());
    expect(h.verifySender).toHaveBeenCalledExactlyOnceWith("studio");
    expect(container.textContent).toContain("Create API key");
    expect(container.textContent).not.toContain("DNS lookup failed");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(container.textContent).toContain("Provider unavailable");
    expect(container.textContent).not.toContain("Ready to send");
    expect(container.textContent).not.toContain("Create API key");
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes the selected domain immediately when the provider blocks key creation", async () => {
  const sender = { id: "team", domain: "team.test", state: "ready", records: [] };
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, service: null });
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sender.mockResolvedValueOnce(sender).mockResolvedValueOnce({ ...sender, state: "pending_dns" });
  h.issueKey.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_DOMAIN_PENDING" }));
  await renderView("tab=sending&senderId=team");
  await act(async () => buttonNamed("Create API key").click());
  expect(h.sender.mock.calls).toEqual([["team"], ["team"]]);
  expect(container.textContent).not.toContain("Ready to send");
  expect(h.verifySender).not.toHaveBeenCalled();
});

it("switches the sending domain, DNS link, API keys, examples and SMTP together, with usage for the whole plan", async () => {
  const service = { id: "managed-mail-team", placement: "standard", hostname: "mail.pool.test" };
  const senders = ["studio.test", "press.test"].map((domain, i) => ({
    domain, id: "id" + i, state: "ready", ownership: "verified", records: [],
  }));
  h.summary.mockResolvedValue({ plan: "team", service, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: senders });
  h.sender.mockResolvedValueOnce(senders[0]).mockResolvedValueOnce(senders[1]);
  h.sendingKeys.mockResolvedValue({ data: [...senders.map((row, i) => ({
    id: "key" + i, name: row.domain, domainId: row.id, prefix: "key_" + i, createdAt: "2026-12-01", lastUsedAt: null,
  })), { id: "relay", name: "Relay", domainId: null, smtp: true, prefix: "relay_key", createdAt: "2026-12-01", lastUsedAt: null }] });
  h.mailboxDomains.mockResolvedValue({ domains: [...senders, { domain: "inbox.test" }].map(row => ({ domain: row.domain, active: true })) });
  h.mailboxes.mockResolvedValue({ mailboxes: [] });
  const base = "serviceId=" + service.id + "&tab=sending";
  await renderView(base);
  expect(h.sender).toHaveBeenCalledExactlyOnceWith("id0");
  expect(container.textContent).toContain("key_0");
  expect(container.textContent).not.toContain("key_1");
  expect(container.textContent).not.toContain("press.test");
  const choose = async (name: string) => {
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Sender domain"]')!.click());
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent === name)!;
    await act(async () => option.click());
    const next = new URL(h.replace.mock.calls.at(-1)![0], "https://cloud.example.test");
    expect(next.searchParams.get("domain")).toBe(name);
    expect(next.searchParams.get("serviceId")).toBe(service.id);
    expect(next.searchParams.has("senderId")).toBe(false);
    await renderView(next.search.slice(1));
  };
  await choose("press.test");
  expect(h.sender).toHaveBeenLastCalledWith("id1");
  expect(container.textContent).not.toContain("key_0");
  expect(container.textContent).toContain("key_1");
  expect(container.textContent).toContain("hello@press.test");
  expect(container.textContent).toContain("494 sends left");
  expect(container.querySelector('a[href*="tab=dns"]')?.getAttribute("href")).toContain("domain=press.test");
  const smtp = container.querySelector<HTMLDetailsElement>("#smtp-settings")!;
  await act(async () => { smtp.open = true; smtp.dispatchEvent(new Event("toggle")); });
  expect(h.mailboxes).toHaveBeenCalledExactlyOnceWith(service.id, "press.test");
  await choose("inbox.test");
  expect(buttonNamed("Set up sending")).toBeTruthy();
  expect(container.textContent).not.toContain("key_0");
  expect(container.textContent).not.toContain("key_1");
  expect(container.textContent).toContain("relay_key");
  expect(h.mailboxes).toHaveBeenLastCalledWith(service.id, "inbox.test");
});

it("opens SMTP for the selected service when arriving from Protocol settings", async () => {
  const service = { id: "managed-mail-shared", placement: "standard", hostname: "mail.example.test" };
  h.summary.mockResolvedValue({ plan: "included", service, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [{ id: "sender-only", domain: "sender.test" }] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.mailboxDomains.mockResolvedValue({ domains: [{ domain: "inbox.test", active: true }] });
  h.mailboxes.mockResolvedValue({ mailboxes: [] });
  await renderView("serviceId=managed-mail-shared&tab=sending&senderView=smtp");
  expect(container.querySelector<HTMLDetailsElement>("#smtp-settings")?.open).toBe(true);
  expect(h.mailboxes).toHaveBeenCalledWith(service.id, "inbox.test");
});

it("keeps sending records available to a previously configured organization", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.sendingUsage.mockResolvedValue({ usedPeriod: 9, reservedPeriod: 2, policy: { period: 500 } });
  await renderView("mailView=sending");
  expect(container.textContent).toContain("9 accepted · 2 pending");
  expect(container.querySelector('[role="meter"][aria-label="Monthly sending"]')?.textContent).toBe("1%");
  expect(container.textContent).toContain("489 sends left");
  expect(container.querySelector('input[aria-label="Sender domain"]')).toBeNull();
});

function workspaceQueue(hold: "complaint_rate" | null = null) {
  const base = {
    pendingRecipients: 0, oldestPendingAgeSeconds: null, acceptedRecipients: 0,
    recipientsPerSecond: 0, unknownMessages: 0, submissionFailures: 0,
    deliveryFailures: 0, bounces: 0, complaints: 0, suppressed: 0,
  };
  const transactional = { ...base, acceptedRecipients: 120, recipientsPerSecond: 2 };
  const marketing = { ...base, pendingRecipients: 17, oldestPendingAgeSeconds: 4, complaints: 3 };
  return { queue: {
    transactional, marketing, total: { ...marketing, acceptedRecipients: 120, recipientsPerSecond: 2 },
    marketingLimit: { enabled: true, paused: false, hold, effectivePerSecond: 8, queueSeconds: 45, maxPendingRecipients: 360 },
  } };
}

it("shows the newsletter hold separately from transactional traffic and delivery outcomes", async () => {
  h.summary.mockResolvedValue({ plan: "solo", service: null, sendingConfigured: true });
  h.sendingQueue.mockResolvedValue(workspaceQueue("complaint_rate"));
  await renderView("mailView=sending");
  const stats = container.querySelector('section[aria-label="Sending activity"]')!;
  expect(stats.querySelector("details")?.open).toBe(false);
  expect(stats.querySelector(':scope > [role="status"]')?.textContent).toContain("Newsletters paused after too many complaints");
  await act(async () => stats.querySelector("summary")!.click());
  expect(stats.textContent).toContain("17 / 360");
  expect(stats.textContent).toContain("4 sec");
  await act(async () => buttonNamed("Transactional", stats).click());
  expect(stats.textContent).toContain("120 · 2 recipients/s");
  expect(stats.textContent).not.toContain("4 sec");
  await act(async () => buttonNamed("Newsletters", stats).click());
  expect(stats.textContent).toContain("Complaints3");
  expect(stats.textContent).not.toContain("120 · 2 recipients/s");
  expect(h.sendingQueue).toHaveBeenCalledTimes(1);
});

it("keeps plan usage visible when the provider queue cannot be read", async () => {
  h.summary.mockResolvedValue({ plan: "solo", service: null, sendingConfigured: true });
  h.sendingQueue.mockRejectedValueOnce(new Error("unfiltered upstream error")).mockResolvedValue(workspaceQueue());
  await renderView("mailView=sending");
  const stats = container.querySelector('section[aria-label="Sending activity"]')!;
  expect(stats.textContent).toContain("Queue data unavailable");
  expect(container.textContent).not.toContain("unfiltered upstream error");
  expect(container.textContent).toContain("4 accepted · 2 pending");
  await act(async () => buttonNamed("Refresh", stats).click());
  expect(stats.textContent).toContain("Workspace queue");
  expect(h.sendingUsage).toHaveBeenCalledTimes(1);
});

it("shows plan recipients and workspace rate ceilings separately from monthly send credits", async () => {
  h.sendingQueue.mockResolvedValue(workspaceQueue());
  h.summary.mockResolvedValue({ plan: "solo", service: null, sendingConfigured: true });
  h.sendingUsage.mockResolvedValue({
    usedPeriod: 91, reservedPeriod: 22, used24h: 9, reserved24h: 2,
    policy: { period: 500, daily: 100, burst: 10, recipientsPerMinute: 120 },
  });
  await renderView("mailView=sending");
  const stats = container.querySelector('section[aria-label="Sending activity"]')!;
  const disclosure = stats.querySelector("details")!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector("summary")?.textContent).toContain("24h · 9 accepted · 2 pending");
  expect(disclosure.querySelector("summary")?.textContent).not.toContain("Workspace queue");
  await act(async () => disclosure.querySelector("summary")!.click());
  expect(disclosure.open).toBe(true);
  expect(stats.textContent).toContain("89");
  expect(stats.textContent).toContain("120 recipients/min");
  expect(stats.textContent).toContain("10 recipients/s");
  expect(stats.textContent).toContain("8 recipients/s");
  expect(container.textContent).toContain("91 accepted · 22 pending");
  expect(h.sendingUsage).toHaveBeenCalledTimes(1);
});

it("refreshes pending sends independently and backs off when the plan is idle", async () => {
  vi.useFakeTimers();
  try {
    h.summary.mockResolvedValue({ plan: "solo", service: null, sendingConfigured: true });
    const policy = { period: 500, daily: 100, burst: 10 };
    h.sendingQueue.mockResolvedValueOnce(workspaceQueue("complaint_rate")).mockResolvedValue({ queue: null });
    h.sendingUsage
      .mockResolvedValueOnce({ usedPeriod: 9, reservedPeriod: 1, used24h: 9, reserved24h: 1, policy })
      .mockResolvedValue({ usedPeriod: 10, reservedPeriod: 0, used24h: 10, reserved24h: 0, policy });
    await renderView("mailView=sending");
    expect(container.textContent).toContain("Paused");
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(container.textContent).toContain("10 accepted · 0 pending");
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(h.sendingUsage).toHaveBeenCalledTimes(2);
    expect(h.sendingQueue).toHaveBeenCalledTimes(2);
    expect(h.sendingKeys).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("recovers domain usage, edits its cap, and displays the shared allowance to a read-only user", async () => {
  h.summary.mockResolvedValue({ plan: "solo", service: null, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [{ id: "d1", domain: "example.test" }] });
  h.sender.mockResolvedValue({ id: "d1", domain: "example.test", state: "ready", records: [] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  const usage = {
    data: [{ identity: "example.test", monthlyCap: 100, accepted: 17, pending: 2 }],
    monthStart: "2026-11-01T00:00:00Z",
    resetAt: "2026-12-01T00:00:00Z",
    unattributed: { accepted: 0, pending: 0 },
  };
  h.identityUsage.mockRejectedValueOnce(new Error("Could not load domain usage"));
  await renderView("mailView=sending&senderView=list");
  const domain = container.querySelector('section[aria-label="Sender domain"]')!;
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load domain usage");
  expect(domain.querySelector('[role="meter"]')).toBeNull();
  expect(domain.textContent).toContain("—");
  expect(domain.textContent).not.toContain("/ 500");

  h.identityUsage.mockResolvedValueOnce({ usage, canEdit: true });
  await act(async () => buttonNamed("Refresh").click());
  expect(h.identityUsage).toHaveBeenLastCalledWith("domains");
  expect(domain.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("19");
  const edit = 'button[aria-label="Domain sending limit · example.test"]';
  await act(async () => domain.querySelector<HTMLButtonElement>(edit)!.click());
  const drawer = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Domain sending limit"]')!;
  expect(drawer.querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(true);
  await act(async () => drawer.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
  h.setCap.mockResolvedValueOnce({ success: true });
  h.identityUsage.mockResolvedValueOnce({
    canEdit: false,
    usage: { ...usage, data: [{ ...usage.data[0]!, monthlyCap: null }] },
  });
  await act(async () => drawer.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
  expect(h.setCap).toHaveBeenCalledExactlyOnceWith("domains", "example.test", null);
  expect(domain.textContent).toContain("19");
  expect(domain.textContent).toContain("From plan allowance");
  expect(domain.textContent).not.toContain("/ 500");
  expect(domain.querySelector('[role="meter"]')).toBeNull();
  expect(domain.querySelector(edit)).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("discloses the overview sending breakdown without refetching usage", async () => {
  h.summary.mockResolvedValue({
    plan: "included", sendingConfigured: true,
    service: { id: "managed-mail-test", placement: "standard", hostname: "mail.example.org", webmailUrl: "https://webmail.example.org" },
  });
  h.sendingUsage.mockResolvedValue({ usedPeriod: 9, reservedPeriod: 2, policy: { period: 500 } });
  await renderView("tab=overview");
  const trigger = buttonNamed("Monthly sending");
  expect(container.textContent).not.toContain("489 sends left");
  expect(container.querySelector('[role="meter"][aria-label="Monthly sending"]')?.textContent).toBe("1%");
  await act(async () => trigger.click());
  expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("9 accepted · 2 pending");
  expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("489 sends left");
  expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("10 extra sends per MB");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(h.sendingUsage).toHaveBeenCalledTimes(1);
});
it("starts a Team subscriber at manual domain setup even when shared hosting is unavailable", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", service: null, hostingAvailable: false, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [] });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.connectDomain.mockResolvedValue({ id: "added-domain", domain: "mail.example.test", state: "pending_dns", records: [] });
  await renderView();
  expect(container.textContent).toContain("Connect your domain");
  expect(container.querySelector("picture")).toBeNull();
  expect(container.textContent).toContain("Shared hosting is currently unavailable");
  expect(container.textContent).not.toContain("View email plans");
  expect(container.textContent).not.toContain("Dedicated mail server");
  expect(h.activate).not.toHaveBeenCalled();
  expect(h.connectDomain).not.toHaveBeenCalled();
  expect(h.sender).not.toHaveBeenCalled();
  const input = container.querySelector<HTMLInputElement>('input[name="domain"]')!;
  expect(input.value).toBe("");
  expect(buttonNamed("Connect domain").disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "mail.example.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(h.connectDomain).toHaveBeenCalledExactlyOnceWith("mail.example.test");
  expect(h.navigate).toHaveBeenCalledWith("/emails?mailView=sending&senderId=added-domain", { scroll: false });
});

it("previews included inboxes and rechecks capacity from the Team Mailboxes tab", async () => {
  const summary = { plan: "team", mailboxPlan: "team", product: "mailboxes", service: null, hostingAvailable: false, sendingConfigured: true };
  h.summary.mockResolvedValue(summary);
  await renderView("tab=mailboxes&preview=sending-limits");

  const preview = container.querySelector('a[href="/mail/inbox-preview.webp"]');
  expect(preview?.querySelector('img[alt="Preview of the OpenShip Mail inbox"]')).not.toBeNull();
  expect(preview?.getAttribute("target")).toBe("_blank");
  expect(container.textContent).toContain("Mailboxes are included in your plan");
  expect(container.textContent).not.toContain("View mailbox plans");
  const sending = [...container.querySelectorAll("a")].find(a => a.textContent === "Manage sending");
  expect(new URLSearchParams(sending?.search).get("mailView")).toBe("sending");
  expect(h.stats).not.toHaveBeenCalled();
  expect(h.mailboxes).not.toHaveBeenCalled();

  let finish!: (value: typeof summary) => void;
  h.summary.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => buttonNamed("Check availability").click());
  expect(buttonNamed("Checking…").disabled).toBe(true);
  await act(async () => finish(summary));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Shared hosting is still unavailable.");

  h.summary.mockResolvedValueOnce({ ...summary, hostingAvailable: true });
  await act(async () => buttonNamed("Check availability").click());
  expect(buttonNamed("Activate mailboxes").disabled).toBe(false);
  expect(container.textContent).not.toContain("unavailable");
  expect(h.activate).not.toHaveBeenCalled();
});

it("reveals sender domains before their usage arrives and keeps the table in place", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", service: null, sendingConfigured: true });
  const domain = { id: "first", domain: "first.test", ownership: "verified" };
  let finishDomains!: () => void;
  let finishUsage!: () => void;
  h.sendingDomains.mockImplementationOnce(() => new Promise(resolve => {
    finishDomains = () => resolve({ data: [domain] });
  }));
  h.identityUsage.mockImplementationOnce(() => new Promise(resolve => {
    finishUsage = () => resolve({ usage: { data: [{ identity: domain.domain, accepted: 8, pending: 2, monthlyCap: 100 }] } });
  }));

  await renderView("tab=domains");
  const table = container.querySelector('table[aria-busy="true"]')!;
  expect(table.querySelectorAll('tbody tr[aria-hidden="true"]')).toHaveLength(2);
  expect(container.querySelector('input[name="domain"]')).toBeNull();
  expect(h.identityUsage).not.toHaveBeenCalled();

  await act(async () => finishDomains());
  expect(container.querySelector("table")).toBe(table);
  expect(table.hasAttribute("aria-busy")).toBe(false);
  expect(table.querySelector("tbody a")?.textContent).toBe(domain.domain);
  expect(table.querySelector('td:nth-child(2) [aria-busy="true"]')).not.toBeNull();

  await act(async () => finishUsage());
  expect(table.querySelector('[aria-busy="true"]')).toBeNull();
  expect(table.textContent).toContain("10 / 100");
  expect(h.sender).not.toHaveBeenCalled();
});

it("keeps a direct DNS visit in the record view while the domain and its records load", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", service: null, sendingConfigured: true });
  const domain = { id: "first", domain: "first.test", ownership: "pending" };
  let finishDomains!: () => void;
  let finishRecords!: () => void;
  h.sendingDomains.mockImplementationOnce(() => new Promise(resolve => {
    finishDomains = () => resolve({ data: [domain] });
  }));
  h.sender.mockImplementationOnce(() => new Promise(resolve => {
    finishRecords = () => resolve({ ...domain, state: "pending_dns", records: [] });
  }));

  await renderView("tab=dns&domain=first.test");
  expect(container.querySelector("table")).toBeNull();
  expect(container.textContent).toContain(domain.domain);
  expect(container.textContent).toContain("DNS records");
  expect(h.sender).not.toHaveBeenCalled();
  await act(async () => finishDomains());
  expect(h.sender).toHaveBeenCalledExactlyOnceWith(domain.id);
  expect(container.querySelector("table")).toBeNull();
  expect(container.textContent).toContain("DNS records");
  await act(async () => finishRecords());
  expect(buttonNamed("Verify").disabled).toBe(false);
});

it("opens each domain on DNS and keeps its records visible after verification", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", service: null, sendingConfigured: true });
  const first = { id: "first", domain: "first.test", ownership: "pending" };
  const second = { id: "second", domain: "second.test", ownership: "verified" };
  const record = { type: "CNAME", name: "key._domainkey.second.test", value: "key.dkim.example.test", status: "pending" };
  const pending = { ...second, state: "verifying", records: [record] };
  h.sendingDomains.mockResolvedValue({ data: [first, second] });
  h.sender.mockResolvedValue(pending);
  h.verifySender.mockResolvedValue({ ...pending, state: "ready", checkedAt: "2026-11-25T12:00:00Z",
    records: [{ ...record, status: "verified" }] });

  h.identityUsage.mockResolvedValue({ canEdit: false, usage: {
    data: [{ identity: second.domain, accepted: 8, pending: 2, monthlyCap: 100 }],
  } });
  await renderView("tab=domains&domain=second.test");
  const table = container.querySelector("table")!;
  const readyRow = [...table.querySelectorAll("tbody tr")].find(row => row.textContent?.includes(second.domain))!;
  const pendingRow = [...table.querySelectorAll("tbody tr")].find(row => row.textContent?.includes(first.domain))!;
  expect(readyRow.textContent).toContain("Ownership verified");
  expect(readyRow.textContent).toContain("10 / 100");
  expect(readyRow.querySelector("a")?.getAttribute("href")).toBe("?tab=dns&domain=second.test");
  expect(pendingRow.querySelector("a")?.getAttribute("href")).toBe("?tab=dns&domain=first.test");
  expect(h.identityUsage).toHaveBeenCalledExactlyOnceWith("domains");
  expect(h.sender).not.toHaveBeenCalled();
  expect(container.querySelector("details")).toBeNull();
  expect(container.textContent).not.toContain("DNS records");

  await act(async () => readyRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await act(async () => buttonNamed("Review DNS records").click());
  expect(h.navigate).toHaveBeenCalledWith("?tab=dns&domain=second.test", { scroll: false });
  await renderView("tab=dns&domain=second.test");
  expect(h.sender).toHaveBeenCalledExactlyOnceWith("second");
  expect(container.textContent).toContain("Confirming sending records");
  expect(container.textContent).toContain(record.name);
  expect(container.textContent).toContain(record.value);
  expect(container.querySelector('input[name="domain"]')).toBeNull();
  expect(h.verifySender).not.toHaveBeenCalled();
  expect(h.senderDnsPlan).not.toHaveBeenCalled();
  h.senderDnsPlan.mockResolvedValue({ data: { status: "none", records: [] } });
  await chooseDnsMethod(container);
  expect(h.senderDnsPlan).toHaveBeenCalledExactlyOnceWith(second.id, "cred_1");
  expect(container.textContent).toContain("No matching domains.");
  await chooseDnsMethod(container, "manual");
  expect(h.senderDnsApply).not.toHaveBeenCalled();

  await act(async () => buttonNamed("Verify").click());
  expect(h.verifySender).toHaveBeenCalledExactlyOnceWith("second");
  expect(h.replace).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Ready to send");
  expect(container.textContent).toContain(record.value);
  expect(h.sender).toHaveBeenCalledTimes(1);

  const back = [...container.querySelectorAll("a")].find(link => link.textContent === "Sender domains")!;
  await renderView(back.search.slice(1));
  expect(container.querySelector("table")).not.toBeNull();
  expect(container.querySelector("details")).toBeNull();

  h.connectDomain.mockResolvedValue({ id: "third", domain: "third.test", state: "pending_dns" });
  await act(async () => buttonNamed("Connect domain").click());
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="domain"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "third.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(h.connectDomain).toHaveBeenCalledExactlyOnceWith("third.test");
  expect(h.navigate).toHaveBeenCalledWith("?tab=dns&domain=third.test", { scroll: false });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps a returning Team subscriber in the mail dashboard from Overview through a test send", async () => {
  h.summary.mockResolvedValue({ plan: "team", mailboxPlan: "team", service: null, hostingAvailable: false, sendingConfigured: true });
  const domain = { id: "team", domain: "team.test" };
  const receipt = { id: "msg1", state: "queued", reason: null };
  h.sendingDomains.mockResolvedValue({ data: [domain] });
  const pending = { ...domain, state: "verifying", records: [] };
  h.sender.mockResolvedValue(pending);
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.testEmail.mockRejectedValueOnce(new Error("Request timed out"))
    .mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_DOMAIN_PENDING" }))
    .mockResolvedValueOnce({ from: "openship@team.test", to: "reader@example.test", receipt });
  h.message.mockResolvedValueOnce({ ...receipt, state: "delivered" });
  await renderView();
  const active = () => container.querySelector('a[aria-current="page"]')?.textContent;
  expect(active()).toBe("Overview");
  expect([...container.querySelectorAll('a[href^="?tab="]')].map(a => a.textContent)).toEqual([
    "Overview", "Mailboxes", "Domains", "Sending",
  ]);
  expect(container.textContent).toContain("Monthly sending");
  expect(container.textContent).toContain("Mailbox activity");
  expect(container.textContent).not.toContain("Send test email");
  await renderView("tab=mailboxes");
  expect(active()).toBe("Mailboxes");
  expect(container.textContent).toContain("Shared hosting is currently unavailable");
  await renderView("tab=domains");
  expect(active()).toBe("Domains");
  const senderLink = [...container.querySelectorAll<HTMLAnchorElement>("table a")].find(link => link.textContent === domain.domain)!;
  expect(senderLink.getAttribute("href")).toBe("?tab=dns&domain=team.test");
  expect(h.stats).not.toHaveBeenCalled();
  expect(h.mailboxes).not.toHaveBeenCalled();
  await renderView(senderLink.search.slice(1));
  expect(active()).toBe("Domains");
  const manage = [...container.querySelectorAll("a")].find(link => link.textContent === "Manage sending")!;
  expect(manage.search).toContain("senderId=team");
  await renderView(manage.search.slice(1));
  expect(active()).toBe("Sending");
  expect(container.textContent).not.toContain("Connect your domain");
  await act(async () => buttonNamed("Send test email").click());
  const form = document.querySelector<HTMLInputElement>('input[type="email"]')!.form!;
  expect(form.textContent).toContain("openship@team.test");
  expect(h.mailboxDomains).not.toHaveBeenCalled();
  expect(h.testEmail).not.toHaveBeenCalled();
  const input = form.querySelector<HTMLInputElement>('input[type="email"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "reader@example.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  h.sender.mockResolvedValue({ ...pending, state: "ready" });
  await act(async () => [...form.querySelectorAll("button")].find(b => b.textContent === "Refresh")!.click());
  expect(input.value).toBe("reader@example.test");
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  expect(h.testEmail).not.toHaveBeenCalled();
  await act(async () => { submit(); });
  expect(form.textContent).toContain("Request timed out");
  h.sender.mockResolvedValueOnce(pending);
  await act(async () => { submit(); });
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  expect(input.value).toBe("reader@example.test");
  await act(async () => [...form.querySelectorAll("button")].find(b => b.textContent === "Refresh")!.click());
  expect(h.testEmail).toHaveBeenCalledTimes(2);
  await act(async () => { submit(); });
  expect(h.testEmail.mock.calls[0]).toEqual(["team", { to: "reader@example.test", idempotencyKey: expect.any(String) }]);
  expect(h.testEmail.mock.calls[1]).toEqual(h.testEmail.mock.calls[0]);
  expect(h.testEmail.mock.calls[2]).toEqual(h.testEmail.mock.calls[0]);
  const modal = document.querySelector('section[aria-label="Test email"]')!;
  expect(modal.textContent).toContain("Queued for sending");
  expect(modal.textContent).toContain("msg1");
  await act(async () => [...modal.querySelectorAll("button")].find(b => b.textContent === "Refresh")!.click());
  expect(modal.textContent).toContain("Accepted by the recipient’s mail server");
});

it("retains activation for an explicitly reserved mailbox host", async () => {
  h.summary.mockResolvedValue({ plan: "team", service: null, hostingAvailable: false, reservedHostingAvailable: true });
  h.activate.mockRejectedValueOnce(new Error("Worker unavailable"));
  await renderView();
  await act(async () => buttonNamed("Activate mailboxes").click());
  expect(h.activate).toHaveBeenCalledWith("dedicated", undefined);
  expect(container.textContent).toContain("Worker unavailable");
});

it("opens dedicated setup alongside an active shared mailbox and navigates to the new service ID", async () => {
  const shared = { id: "shared-mail", placement: "standard", hostname: "mail.pool.test", webmailUrl: "https://mail.pool.test" };
  const summary = { plan: "included", defaultProduct: "mailboxes", service: shared, services: [shared], reservedGrant: { plan: "business" },
    limits: { mailboxes: 1, domains: 1, storageMB: 1024, recipients: 500 } };
  h.stats.mockResolvedValue({ domains: { total: 1 }, mailboxes: { total: 1 }, storageBytes: 14745 });
  h.summary.mockResolvedValue(summary);
  await renderView("hosting=cloud");
  const cards = container.querySelectorAll<HTMLAnchorElement>('section[aria-label="Email plans"] a');
  expect(Array.from(cards, card => card.getAttribute("href"))).toEqual([
    "/emails?hosting=cloud&serviceId=shared-mail", "/emails?hosting=cloud&mailView=dedicated",
  ]);
  expect(cards[0]!.textContent).toContain("Included with compute");
  expect(cards[1]!.textContent).toContain("Business");
  expect(cards[1]!.textContent).toContain("Connect your domain");
  expect(h.stats.mock.calls).toEqual([[shared.id]]);
  expect(cards[0]!.querySelector("dl")?.textContent).toContain("Storage14.4 KB / 1 GB");
  expect(cards[1]!.querySelector("dl")).toBeNull();
  expect(h.mailboxDomains).not.toHaveBeenCalled();
  await renderView(cards[1]!.search.slice(1));
  expect(container.querySelector('a[href="/emails?hosting=cloud"]')?.textContent).toBe("Email plans");
  expect(container.textContent).toContain("Set up your inboxes");
  expect(container.textContent).not.toContain("mail.pool.test");
  expect(h.stats.mock.calls).toEqual([[shared.id]]);
  h.startDedicatedInbox.mockResolvedValue({ serviceId: "assigned-service" });
  await act(async () => buttonNamed("Add mailbox domain").click());
  expect(h.openWebmailApp).not.toHaveBeenCalled();
  expect(h.navigate).toHaveBeenLastCalledWith("/emails?hosting=cloud&serviceId=assigned-service&tab=domains&mailView=add-domain", { scroll: false });
});

it("starts with the mailbox domain and offers the Apps installer only after the dedicated engine is ready", async () => {
  const id = "paid-business";
  const address = { mode: "custom", customDomain: "webmail.studio.test" };
  const service = { id, placement: "dedicated", provisioning: "vm", webmailSetup: {} };
  const result = { plan: "business", product: "dedicated", service, services: [{ ...service, plan: "business" }] };
  h.summary.mockResolvedValue(result);
  await renderView("serviceId=" + id);
  expect(container.textContent).toContain("Add mailbox domain");
  expect(container.textContent).not.toContain("Set up webmail");
  expect(h.activate).not.toHaveBeenCalled();
  expect(h.checkout).not.toHaveBeenCalled();

  h.summary.mockResolvedValue({ ...result, service: { ...service, webmailSetup: { address, needsHostAssignment: true } } });
  await renderView("mailView=connect");
  await renderView("serviceId=" + id);
  await openInboxSetup();
  expect(container.querySelector('a[href="/support?new=1&topic=billing"]')).toBeTruthy();
  const domainField = container.querySelector<HTMLInputElement>('input[name="domain"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(domainField, "studio.test");
    domainField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  h.connectDomain.mockResolvedValue({ id: "studio", domain: "studio.test", state: "pending_dns",
    records: [{ type: "TXT", name: "_oblien-mail.studio.test", value: "verify=preview", status: "pending" }] });
  expect(buttonNamed("Review DNS records")).toBeDefined();
  expect(domainField.form?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).not.toContain("AAAA");
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(h.configureInboxDomain).toHaveBeenCalledWith(id, "studio.test", true, "studio");
  expect(container.textContent).toContain("_oblien-mail.studio.test");
  expect(container.textContent).not.toContain("_openship-mail.studio.test");
  h.configureInboxDomain.mockClear();

  h.summary.mockResolvedValue({ ...result, service: { ...service, provisioning: "network",
    customerDns: { ipv6: "2001:db8::4" }, webmailSetup: { address } } });
  await renderView("mailView=connect");
  await renderView("serviceId=" + id);
  expect(h.configureInboxDomain).not.toHaveBeenCalled();
  await openInboxSetup();
  expect(container.querySelector('input[name="domain"]')).toBeTruthy();

  h.summary.mockResolvedValue({ ...result, service: { ...service, provisioning: "install", webmailSetup: {
    readyHostname: "mail.studio.test", needsInstall: true, runtime: { engine: "ready", webmail: "pending" },
  } } });
  await renderView("mailView=connect");
  await renderView("serviceId=" + id);
  h.openWebmailApp.mockResolvedValue({ projectId: "existing-draft", view: "installer" });
  await act(async () => buttonNamed("Set up webmail").click());
  expect(h.openWebmailApp).toHaveBeenCalledWith(id);
  expect(h.navigate).toHaveBeenLastCalledWith("/apps/new/webmail?projectId=existing-draft");
});

it("takes a single shared plan straight into its mailbox dashboard", async () => {
  const id = "managed-mail-shared";
  const account = { plan: "included", accountPlans: { mailboxes: "included", mailboxServiceId: id },
    services: [{ id, placement: "standard" }] };
  h.summary.mockResolvedValueOnce({ ...account, service: null })
    .mockResolvedValue({ ...account, service: { id, placement: "standard", hostname: "mail.pool.test", webmailUrl: "https://mail.pool.test" } });
  await renderView("hosting=cloud");
  expect(h.summary).toHaveBeenCalledWith(null, "plans");
  expect(h.replace).toHaveBeenCalledWith("/emails?hosting=cloud&serviceId=" + id);
  await renderView("hosting=cloud&serviceId=" + id);
  expect(h.summary).toHaveBeenLastCalledWith(id, "service");
  expect(container.querySelector('section[aria-label="Email plans"]')).toBeNull();
  expect(container.querySelector('h1')?.closest("header")?.textContent).toContain("Shared mailboxes");
  expect(h.stats).toHaveBeenCalledWith(id, { inbox: true });
});

it("opens a single dedicated service directly and counts its assigned grant once", async () => {
  const host = { id: "private-one", placement: "dedicated" };
  h.summary.mockResolvedValue({ plan: null, service: null, services: [host], accountPlans: {},
    reservedGrant: { plan: "business", serviceId: host.id } });
  await renderView("hosting=cloud");
  expect(h.replace).toHaveBeenCalledWith("/emails?hosting=cloud&serviceId=private-one");
  expect(container.querySelector('section[aria-label="Email plans"]')).toBeNull();
});

it("opens a separately purchased Sending API without loading the compute mailbox", async () => {
  const shared = { id: "shared-send", placement: "standard", hostname: "mail.pool.test", webmailUrl: "https://mail.pool.test" };
  h.summary.mockResolvedValue({ plan: "team", product: "sending", mailboxPlan: "included", service: shared, services: [shared],
    accountPlans: { sending: "team", mailboxes: "included", mailboxServiceId: shared.id }, sendingConfigured: true });
  h.sendingDomains.mockResolvedValue({ data: [{ domain: "sent.test", disabled: false }, { domain: "old.test", disabled: true }] });
  await renderView("hosting=cloud");
  const cards = container.querySelectorAll<HTMLAnchorElement>('section[aria-label="Email plans"] a');
  expect(Array.from(cards, card => card.getAttribute("href"))).toEqual([
    "/emails?hosting=cloud&serviceId=shared-send", "/emails?hosting=cloud&mailProduct=sending",
  ]);
  expect(cards[1]!.querySelector("dl")?.textContent).toBe("Sender domains1Monthly sending4/ 500");
  expect(cards[1]!.textContent).toContain("Plan sending allowance");
  expect(cards[0]!.textContent).not.toContain("Monthly sending");
  h.stats.mockClear();
  await renderView(cards[1]!.search.slice(1));
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Sending");
  expect(container.querySelector('a[href="https://mail.pool.test/"]')).toBeNull();
  expect(h.stats).not.toHaveBeenCalled();
  expect(h.mailboxDomains).not.toHaveBeenCalled();
});

it("gives two dedicated orders on the same tier separate links and checkout state", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null, accountPlans: {}, services: [
    { id: "first", placement: "dedicated", plan: "team", hostname: "mail.first.test" },
    { id: "second", placement: "dedicated", plan: "team", pendingCheckout: true },
  ] });
  await renderView("hosting=cloud");
  const cards = container.querySelectorAll<HTMLAnchorElement>('section[aria-label="Email plans"] a');
  expect(Array.from(cards, card => card.search)).toEqual(["?hosting=cloud&serviceId=first", "?hosting=cloud&serviceId=second"]);
  expect(cards[0]!.textContent).not.toContain("mail.first.test");
  expect(cards[0]!.getAttribute("aria-label")).not.toBe(cards[1]!.getAttribute("aria-label"));
  expect(cards[1]!.textContent).toContain("Resume checkout");
  expect(h.stats.mock.calls).toEqual([["first"]]);
  expect(cards[1]!.querySelector("dl")).toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
});

it("keeps usage on its own service card when another mail worker is unavailable", async () => {
  h.summary.mockResolvedValue({
    plan: "included", service: null, accountPlans: { mailboxes: "included", mailboxServiceId: "shared" },
    limits: { mailboxes: 1, domains: 1, storageMB: 1024, recipients: 500 },
    services: [
      { id: "shared", placement: "standard" },
      { id: "private", placement: "dedicated", storageGB: 50 },
      { id: "installing", placement: "dedicated", provisioning: true },
    ],
  });
  h.stats.mockImplementation(async id => {
    if (id === "shared") throw new Error("Worker unavailable");
    return { domains: { total: 2 }, mailboxes: { total: 0 }, storageBytes: 0 };
  });
  await renderView("hosting=cloud");
  const cards = container.querySelectorAll<HTMLAnchorElement>('section[aria-label="Email plans"] a');
  expect(cards[0]!.textContent).toContain("Usage unavailable");
  expect(cards[1]!.querySelector("dl")?.textContent).toBe("Domains2Mailboxes0Storage0 B / 50 GB");
  expect(cards[2]!.querySelector("dl")).toBeNull();
  expect(h.stats.mock.calls).toEqual([["shared"], ["private"]]);
});

it("takes the legacy dedicated entry to dedicated mail pricing without loading customer VMs", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null });
  await renderView("hosting=cloud&mailView=dedicated");
  expect(container.textContent).toContain("Dedicated mail server");
  expect(container.querySelector('a[href*="mailProduct=dedicated"]')?.textContent).toContain(
    "View email plans",
  );
  expect(h.destinations).not.toHaveBeenCalled();
  expect(h.activate).not.toHaveBeenCalled();
});

it("keeps active mailbox services inside their admin panel on an API deep link", async () => {
  h.summary.mockResolvedValue({
    plan: "included",
    service: {
      id: "managed-mail-test",
      placement: "standard",
      hostname: "mail.example.org",
      webmailUrl: "https://webmail.example.org",
    },
  });
  h.mailboxDomains.mockResolvedValue({ domains: [] });
  await renderView("mailView=sending");
  expect(buttonNamed("Add domain")).toBeTruthy();
  expect(container.textContent).not.toContain("Aliases");
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Sending");
  expect(container.querySelector("legend")).toBeNull();
  expect(h.catalog).not.toHaveBeenCalled();
});

it("shows the reserved VM state until its mail worker is ready", async () => {
  h.summary.mockResolvedValue({
    plan: "included",
    service: {
      id: "managed-mail-pending",
      placement: "dedicated",
      cloudServerId: "vm",
      provisioning: "network",
    },
  });
  await act(async () =>
    root.render(
      <PlatformProvider selfHosted={false} deployMode="cloud" authMode="cloud">
        <I18nProvider>
          <MailConsole />
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
  expect(container.getElementsByTagName("button").length).toBeGreaterThan(0);
  expect(container.textContent).toContain("Cancel VM request");
  expect(container.textContent).not.toContain("Incoming · IMAP");
  expect(h.stats).not.toHaveBeenCalled();
});

function mockMailPlans() {
  h.summary.mockResolvedValue({ plan: null, service: null, hostingAvailable: true });
  h.catalog.mockReturnValue({
    loading: false,
    payload: {
      mail: {
        products: {
          mailboxes: { name: "Shared mailboxes" },
          dedicated: { name: "Dedicated mail server" },
          sending: { name: "Sending API" },
        },
        dedicatedStorage: [
          { storageGB: 100, vmMonthlyCents: 2400 },
          { storageGB: 200, vmMonthlyCents: 2900 },
        ],
        tiers: [
          {
            id: "team",
            name: "Team",
            description: "For small teams.",
            checkoutPlan: "team",
            popular: true,
            monthlyCents: 900,
            sendingMonthlyCents: 500,
            domains: 50,
            mailboxes: 5,
            storageMB: 25600,
            recipients: 25000,
            recipientsPerMinute: 240,
          },
        ],
      },
    },
  });
  h.checkout.mockRejectedValue(new Error("Offline checkout"));
}

async function renderSelfHostedSetup() {
  h.query = "serverId=my-vps";
  h.stats.mockResolvedValue(null);
  h.registry.mockResolvedValue({ servers: [] });
  h.status.mockResolvedValue({ serverId: "my-vps", active: false, domain: "studio.test", steps: [{ id: 1, status: "pending" }] });
  await act(async () => root.render(
    <PlatformProvider selfHosted deployMode="selfhosted" authMode="local">
      <I18nProvider><ModalProvider><MailConsole /></ModalProvider></I18nProvider>
    </PlatformProvider>,
  ));
}

it("starts with managed sending and keeps setup open while connecting and paying for sending only", async () => {
  mockMailPlans();
  const open = vi.fn();
  vi.stubGlobal("open", open);
  await renderSelfHostedSetup();
  expect(buttonNamed("OpenShip managed sending").getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).not.toContain("SMTP username");
  await act(async () => buttonNamed("Generate").click());
  const password = container.querySelector<HTMLInputElement>('input[placeholder*="Strong password"]')!.value;
  await act(async () => buttonNamed("Continue").click());
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog().textContent).toContain("Sending API");
  expect(dialog().textContent).toContain("Why use OpenShip managed sending?");
  expect(dialog().textContent).toContain("sending IPs and their reputation");
  expect(dialog().textContent).toContain("send-only key for that domain");
  expect(dialog().textContent).toContain("$5");
  expect(dialog().textContent).not.toContain("Mailboxes");
  expect(h.summary).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Choose Team", dialog()).click());
  expect(h.startConnect).toHaveBeenCalledOnce();
  expect(h.checkout).not.toHaveBeenCalled();
  h.linked = true;
  await renderSelfHostedSetup();
  h.checkout.mockResolvedValueOnce({ url: "https://checkout.stripe.com/mail" });
  await act(async () => buttonNamed("Choose Team", dialog()).click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "sending", { returnMode: "tab" });
  expect(open).toHaveBeenCalledWith("https://checkout.stripe.com/mail", "_blank", "noopener,noreferrer");
  expect(h.setup).not.toHaveBeenCalled();
  h.summary.mockResolvedValue({ plan: "included", service: null });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(dialog()).not.toBeNull();
  expect(h.connectDomain).not.toHaveBeenCalled();
  h.summary.mockResolvedValue({ plan: "team", defaultProduct: "sending", service: null,
    subscriptionPlan: { product: "sending", plan: "team" } });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(dialog()).toBeNull();
  expect(container.querySelector<HTMLInputElement>('input[placeholder*="Strong password"]')!.value).toBe(password);
  expect(h.connectDomain).not.toHaveBeenCalled();
  const sender = { id: "sender-1", domain: "studio.test", records: [] };
  h.connectDomain.mockResolvedValueOnce({ ...sender, state: "pending_dns" });
  await act(async () => buttonNamed("Connect domain").click());
  expect(h.connectDomain).toHaveBeenCalledExactlyOnceWith("studio.test");
  expect(container.textContent).not.toContain("Start Setup");
  h.verifySender.mockResolvedValueOnce({ ...sender, state: "ready" });
  await act(async () => buttonNamed("Verify").click());
  h.setup.mockResolvedValueOnce(undefined);
  await act(async () => buttonNamed("Start Setup").click());
  expect(h.setup).toHaveBeenCalledOnce();
  expect(h.enableApiRelay).not.toHaveBeenCalled();
  expect(h.setup.mock.calls[0]![3].relay).toEqual({ senderId: "sender-1" });
  await act(async () => h.setup.mock.calls[0]![4]({ event: "complete", success: true, relayConfigured: true, domain: "studio.test", mailDomain: "mail.studio.test" }));
  expect(h.enableApiRelay).not.toHaveBeenCalled();
  expect(h.saveRelay).not.toHaveBeenCalled();
});

it("requests a Desktop return and never advances on a different subscription", async () => {
  mockMailPlans();
  h.linked = true;
  vi.stubGlobal("desktop", { isDesktop: true });
  vi.stubGlobal("open", vi.fn());
  h.checkout.mockResolvedValueOnce({ url: "https://checkout.stripe.com/mail" });
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Continue").click());
  await act(async () => buttonNamed("Choose Team", document).click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "sending", { returnMode: "desktop" });
  for (const [plan, product] of [["team", "mailboxes"], ["solo", "sending"]]) {
    h.summary.mockResolvedValue({ plan, service: null, subscriptionPlan: { product, plan } });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Connect domain");
  }
  expect(h.setup).not.toHaveBeenCalled();
  expect(h.connectDomain).not.toHaveBeenCalled();
});

it("can use existing sending capacity and invalidates verification after editing the domain", async () => {
  mockMailPlans();
  h.linked = true;
  h.summary.mockResolvedValue({ plan: "included", service: null, sendingAllowance: 10000 });
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Continue").click());
  await act(async () => buttonNamed("Use this plan", document).click());
  h.connectDomain.mockResolvedValueOnce({ id: "existing", domain: "studio.test", state: "ready", records: [] });
  await act(async () => buttonNamed("Connect domain").click());
  expect(buttonNamed("Start Setup").disabled).toBe(true);
  const input = container.querySelector<HTMLInputElement>('input[placeholder="example.com"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "different.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).not.toContain("Start Setup");
  expect(h.checkout).not.toHaveBeenCalled();
  expect(h.enableApiRelay).not.toHaveBeenCalled();
});

it("keeps the self-hosted domain upgrade on Sending API plans when included domains are full", async () => {
  mockMailPlans();
  h.linked = true;
  h.summary.mockResolvedValue({ plan: "included", product: "mailboxes", sendingDomainLimit: 1, service: null });
  h.connectDomain.mockRejectedValueOnce(new ApiError(409, "Conflict", { code: "MAIL_SENDING_DOMAIN_LIMIT" }));
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Continue").click());
  await act(async () => buttonNamed("Use this plan", document).click());
  await act(async () => buttonNamed("Connect domain").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sending API");
  expect(dialog.textContent).not.toContain("Use this plan");
  expect(dialog.textContent).not.toContain("Mailboxes");
  await act(async () => buttonNamed("Choose Team", dialog).click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "sending", { returnMode: "tab" });
  expect(h.setup).not.toHaveBeenCalled();
});

it("uses the selected dedicated allowance and ignores a completion for a different domain", async () => {
  mockMailPlans();
  h.linked = true;
  const id = "managed-mail-own";
  h.summary.mockResolvedValue({ plan: null, services: [{ id, placement: "dedicated", plan: "team" }] });
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Generate").click());
  await act(async () => buttonNamed("Continue").click());
  await act(async () => buttonNamed("Use this plan", document).click());
  expect(h.sendingScope).toHaveBeenCalledWith(id);
  h.connectDomain.mockResolvedValueOnce({ id: "own", domain: "studio.test", state: "ready", records: [] });
  await act(async () => buttonNamed("Connect domain").click());
  h.setup.mockResolvedValueOnce(undefined);
  await act(async () => buttonNamed("Start Setup").click());
  expect(h.setup.mock.calls[0]![3].relay).toEqual({ senderId: "own", serviceId: id });
  await act(async () => h.setup.mock.calls[0]![4]({ event: "complete", success: true, domain: "other.test" }));
  expect(h.enableApiRelay).not.toHaveBeenCalled();
  expect(h.saveRelay).not.toHaveBeenCalled();
  expect(h.checkout).not.toHaveBeenCalled();
});

it("does not replace a pending inbox purchase with a sending checkout", async () => {
  mockMailPlans();
  h.linked = true;
  h.summary.mockResolvedValue({ plan: null, service: null, pendingPlan: "team", pendingProduct: "mailboxes" });
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Continue").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Pending team checkout");
  expect(dialog.textContent).not.toContain("Choose Team");
  expect(dialog.textContent).not.toContain("Resume checkout");
  expect(h.checkout).not.toHaveBeenCalled();
});

it("keeps direct delivery independent from any relay or Cloud plan", async () => {
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Direct delivery").click());
  await act(async () => buttonNamed("Generate").click());
  h.setup.mockResolvedValueOnce(undefined);
  await act(async () => buttonNamed("Start Setup").click());
  await act(async () => h.setup.mock.calls[0]![4]({ event: "complete", success: true, domain: "studio.test" }));
  expect(h.summary).not.toHaveBeenCalled();
  expect(h.checkout).not.toHaveBeenCalled();
  expect(h.saveRelay).not.toHaveBeenCalled();
  expect(h.enableApiRelay).not.toHaveBeenCalled();
});

it("keeps SMTP credentials provider-specific and avoids Cloud for manual delivery", async () => {
  await renderSelfHostedSetup();
  await act(async () => buttonNamed("Generate").click());
  await act(async () => buttonNamed("Custom SMTP").click());
  expect(buttonNamed("Start Setup").disabled).toBe(true);
  const edit = async (label: string, value: string) => act(async () => {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await edit("SMTP password", "first-service");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Provider"]')!.click());
  const provider = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.includes("Amazon SES"))!;
  await act(async () => provider.click());
  expect(container.querySelector<HTMLInputElement>('input[aria-label="SMTP password"]')!.value).toBe("");
  await edit("SMTP username", "mail-user");
  await edit("SMTP password", "second-service");
  h.setup.mockResolvedValueOnce(undefined);
  h.saveRelay.mockResolvedValueOnce({});
  await act(async () => buttonNamed("Start Setup").click());
  await act(async () => h.setup.mock.calls[0]![4]({ event: "complete", success: true, domain: "studio.test", mailDomain: "mail.studio.test" }));
  expect(h.saveRelay).toHaveBeenCalledExactlyOnceWith("my-vps", {
    provider: "ses", scope: "all", region: "us-east-1", host: undefined, port: 587,
    username: "mail-user", password: "second-service",
  });
  expect(h.summary).not.toHaveBeenCalled();
  expect(h.enableApiRelay).not.toHaveBeenCalled();
});

it("shows the current tier on the pricing card without duplicating the plan dashboard", async () => {
  mockMailPlans();
  h.summary.mockResolvedValue({
    plan: "team", product: "mailboxes", hasBillingAccount: true,
    services: [{ id: "managed-mail-123", plan: "team", placement: "dedicated", storageGB: 100 }],
  });
  await act(async () => root.render(<I18nProvider><EmailPlans /></I18nProvider>));
  expect(buttonNamed("Current plan").closest("article")).not.toBeNull();
  expect(container.textContent).not.toContain("Open mail dashboard");
  expect(container.querySelector('a[href*="/emails"]')).toBeNull();
});

it.each(["mailboxes", "sending", "dedicated"] as const)("shows the catalog rate on %s plan cards", async product => {
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: null, service: null, checkoutEnabled: true });
  await act(async () => root.render(<I18nProvider><EmailPlans requestedProduct={product} /></I18nProvider>));
  const card = buttonNamed("Choose Team").closest("article")!;
  expect(card.textContent).toContain("240 recipients/min");
});

it("keeps the loading announcement accessible and replaces the plan skeleton with live offers", async () => {
  h.summary.mockResolvedValue({ plan: null, service: null });
  const renderPlans = () => act(async () => root.render(<I18nProvider><EmailPlans /></I18nProvider>));
  await renderPlans();
  const status = () => container.querySelector('#email-plans [role="status"][aria-busy="true"]');
  expect(status()?.getAttribute("aria-label")).toBe("Loading email plans…");
  expect(container.textContent).not.toContain("Loading email plans");
  expect(container.querySelector("#email-plans button")).toBeNull();
  mockMailPlans();
  await renderPlans();
  expect(status()).toBeNull();
  expect(buttonNamed("Choose Team")).toBeDefined();
  expect(h.checkout).not.toHaveBeenCalled();
});

it("puts one Mail switch beside the billing tabs and updates the cards in place", async () => {
  mockMailPlans();
  await act(async () => root.render(
    <I18nProvider>
      <CloudPurchaseProvider tabs="header" management product="email" navigateProduct={h.navigate}>
        <BillingHeader />
        <CloudPurchaseTabs />
        <EmailPlans requestedProduct="dedicated" />
      </CloudPurchaseProvider>
    </I18nProvider>,
  ));
  const bar = container.querySelector('[role="tablist"]')!.closest("fieldset")!;
  const options = [...bar.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
  expect(options.map(button => button.value)).toEqual(["mailboxes", "sending", "dedicated"]);
  expect(container.querySelector("#email-plans button[value=dedicated]")).toBeNull();
  expect(options[2]!.getAttribute("aria-pressed")).toBe("true");
  const price = () => container.querySelector("article [data-plan-price]")?.textContent;
  expect(price()).toBe("$29");
  await act(async () => options[1]!.click());
  expect(options[1]!.getAttribute("aria-pressed")).toBe("true");
  expect(price()).toBe("$5");
  await act(async () => options[0]!.click());
  expect(price()).toBe("$9");
  expect(h.checkout).not.toHaveBeenCalled();
});

it("closes hosted plan purchases while keeping the Email API purchase available", async () => {
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: null, service: null, hostedEnrollmentEnabled: false, checkoutEnabled: true });
  await act(async () => root.render(<I18nProvider><EmailPlans requestedProduct="mailboxes" /></I18nProvider>));
  expect(buttonNamed("Choose Team").disabled).toBe(true);
  await act(async () => container.querySelector<HTMLButtonElement>('button[value="dedicated"]')!.click());
  expect(buttonNamed("Choose Team").disabled).toBe(true);
  await act(async () => container.querySelector<HTMLButtonElement>('button[value="sending"]')!.click());
  expect(buttonNamed("Choose Team").disabled).toBe(false);
  await act(async () => buttonNamed("Choose Team").click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "sending");
});

it("uses the same pricing card for mailbox and sending checkout at their respective prices", async () => {
  mockMailPlans();
  await act(async () =>
    root.render(
      <I18nProvider>
        <EmailPlans requestedPlan="team" />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('article[aria-current="true"]')?.textContent).toContain("$9");
  await act(async () => buttonNamed("Choose Team").click());
  expect(h.checkout).toHaveBeenCalledExactlyOnceWith("team", "mailboxes");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[value="sending"]')!.click(),
  );
  const card = container.querySelector("article")!;
  expect(card.textContent).toContain("$5");
  expect(card.textContent).toContain("Most popular");
  expect(card.textContent).toContain("25,000");
  expect(card.textContent).not.toContain("Storage");
  await act(async () => buttonNamed("Choose Team").click());
  expect(h.checkout).toHaveBeenLastCalledWith("team", "sending");
});

it("offers a paid sender the same tier with mailboxes through subscription review", async () => {
  mockMailPlans();
  h.summary.mockResolvedValue({ plan: "team", product: "sending", mailboxPlan: null, service: null,
    subscriptionTarget: "account", subscriptionPlan: { plan: "team", product: "sending" } });
  h.changeStatus.mockResolvedValue({ change: null, pending: false });
  h.previewChange.mockRejectedValue(new Error("Quote unavailable"));
  await act(async () => root.render(<I18nProvider><EmailPlans requestedProduct="mailboxes" /></I18nProvider>));
  const choose = buttonNamed("Choose Team");
  expect(choose.disabled).toBe(false);
  await act(async () => choose.click());
  expect(h.previewChange).toHaveBeenCalledExactlyOnceWith("account", {
    plan: "team", product: "mailboxes", idempotencyKey: expect.any(String), storageGB: undefined,
  });
  expect(h.checkout).not.toHaveBeenCalled();
  expect(h.confirmChange).not.toHaveBeenCalled();
});

it("configures storage in the chosen dedicated plan and uses its reviewed price for checkout", async () => {
  mockMailPlans();
  await act(async () =>
    root.render(
      <I18nProvider>
        <EmailPlans requestedProduct="dedicated" />
      </I18nProvider>,
    ),
  );
  expect(document.querySelector('select, input[type="radio"]')).toBeNull();
  const card = container.querySelector("article")!;
  for (const label of card.querySelectorAll("dt"))
    expect(label.querySelector("svg")).not.toBeNull();
  await act(async () => buttonNamed("Choose Team").click());
  const dialog = document.querySelector('[role="dialog"]')!;
  const size = (gb: number) => dialog.querySelector<HTMLInputElement>(`input[value="${gb}"]`)!;
  expect(size(100).checked).toBe(true);
  expect(dialog.textContent).toContain("240 recipients/min");
  const confirm = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent === "Continue to checkout",
  )!;
  await act(async () => confirm.click());
  const originalId = h.checkout.mock.calls[0]![2].purchaseId;
  await act(async () => size(200).click());
  expect(dialog.querySelector('[aria-live="polite"]')?.textContent).toContain("$34");
  expect(card.textContent).toContain("100 GB");
  await act(async () => confirm.click());
  expect(h.checkout).toHaveBeenLastCalledWith("team", "dedicated", {
    storageGB: 200,
    expectedMonthlyCents: 3400,
    purchaseId: expect.any(String),
  });
  const newId = h.checkout.mock.calls[1]![2].purchaseId;
  expect(newId).not.toBe(originalId);
  await act(async () => confirm.click());
  expect(h.checkout.mock.calls[2]![2].purchaseId).toBe(newId);
});

it("opens a linked dedicated plan at the requested size and waits for confirmation", async () => {
  mockMailPlans();
  await act(async () =>
    root.render(
      <I18nProvider>
        <EmailPlans requestedProduct="dedicated" requestedPlan="team" requestedStorage={200} />
      </I18nProvider>,
    ),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLInputElement>('input[value="200"]')?.checked).toBe(true);
  await act(async () =>
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.checkout).not.toHaveBeenCalled();
});

it.each(["mailboxes", "sending", "dedicated"])(
  "opens the current %s subscription and confirms its quoted price",
  async (product) => {
    mockMailPlans();
    const target = product === "dedicated" ? "managed-mail-123" : "account";
    const account = {
      plan: "solo",
      subscriptionTarget: target,
      product,
      defaultProduct: product,
      service: null,
      services: product === "dedicated" ? [{ id: target, placement: "dedicated", plan: "solo", storageGB: 100 }] : [],
    };
    h.summary.mockResolvedValue(account);
    await renderView(product === "dedicated" ? "serviceId=" + target : "");
    expect(container.querySelector('a[href*="changeMail="]')?.getAttribute("href")).toContain(
      "changeMail=" + target,
    );
    h.changeStatus.mockResolvedValue({ change: null, pending: false });
    await act(async () =>
      root.render(
        <I18nProvider>
          <EmailPlans changeTarget={target} />
        </I18nProvider>,
      ),
    );
    const quote = {
      id: "quote",
      current: { name: "Solo", priceCents: 300 },
      next: { name: "Team", priceCents: 900 },
      direction: "upgrade",
      currency: "usd",
      allowances: {
        current: { domains: 10, recipients: 5000, recipientsPerMinute: 120 },
        next: { domains: 50, recipients: 25000, recipientsPerMinute: 240 },
      },
      amountDueNow: 150,
      unusedTimeCredit: 100,
      remainingTimeCharge: 250,
      nextInvoiceAmount: 900,
      interval: "monthly",
      effectiveAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      resize: null,
    };
    h.previewChange.mockResolvedValue(quote);
    h.confirmChange.mockResolvedValue({
      ...quote,
      id: "change",
      status: "payment_pending",
      paymentUrl: "https://invoice.stripe.com/pay/test",
      cancelable: true,
    });
    await act(async () => buttonNamed("Choose Team").click());
    if (product === "dedicated") {
      const config = document.querySelector<HTMLElement>('[role="dialog"]')!;
      await act(async () => config.querySelector<HTMLInputElement>('input[value="200"]')!.click());
      await act(async () =>
        [...config.querySelectorAll("button")]
          .find((b) => b.textContent === "Review plan change")!
          .click(),
      );
    }
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("$1.50");
    expect(dialog.querySelector("table")?.textContent).toContain("Monthly sends5,00025,000");
    expect(dialog.querySelector("table")?.textContent).toContain("120 recipients/min240 recipients/min");
    expect(h.previewChange).toHaveBeenCalledWith(target, {
      plan: "team",
      storageGB: product === "dedicated" ? 200 : undefined,
      idempotencyKey: expect.any(String),
    });
    expect(h.confirmChange).not.toHaveBeenCalled();
    const confirm = [...dialog.querySelectorAll("button")].find((b) =>
      b.textContent?.toLowerCase().includes("confirm upgrade"),
    )!;
    await act(async () => confirm.click());
    expect(h.confirmChange).toHaveBeenCalledExactlyOnceWith(target, "quote");
    expect(dialog.querySelector('a[href^="https://invoice.stripe.com/"]')).not.toBeNull();
    expect(h.checkout).not.toHaveBeenCalled();
  },
);

it.each(["desktop", "self-hosted"] as const)("links Cloud from %s Sending and restores domain routing on return", async mode => {
  const sender = { id: "d1", domain: "example.net", state: "ready", records: [] };
  h.sendingDomains.mockResolvedValue({ data: [sender] });
  h.sender.mockResolvedValue(sender);
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.webmailKey.mockResolvedValue({ sending: null });
  const render = () => act(async () => root.render(
    <PlatformProvider selfHosted={mode === "self-hosted"} deployMode={mode === "desktop" ? "desktop" : "selfhosted"} authMode="local">
      <I18nProvider><ModalProvider><InstanceSending serverId="my-vps" primaryDomain={sender.domain} webmailReady /></ModalProvider></I18nProvider>
    </PlatformProvider>));
  await render();
  expect(h.summary).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Connect to OpenShip Cloud").click());
  expect(h.startConnect).toHaveBeenCalledOnce();
  h.linked = true;
  h.summary.mockResolvedValue({ plan: null });
  await render();
  expect(container.querySelector('a[href*="mailProduct=sending"]')?.getAttribute('href')).toContain("organizationId=cloud-org");
  h.summary.mockResolvedValue(mode === "desktop"
    ? { plan: null, sendingConfigured: true, sendingAllowance: 25_000 }
    : { plan: "team", sendingConfigured: true, limits: { recipients: 25_000 } });
  await act(async () => root.render(null));
  await render();
  h.connectWebmail.mockImplementation(async () => {
    h.webmailKey.mockResolvedValue({ sending: { apiOrigin: "https://api.example.net", keyId: "pat_send" } });
    h.sendingKeys.mockResolvedValue({ data: [{ id: "pat_send", domainId: sender.id, prefix: "opsh_send", createdAt: "2026-01-01" }] });
  });
  await act(async () => buttonNamed("Enable webmail sending").click());
  expect(h.connectWebmail).toHaveBeenCalledWith("my-vps", sender.id);
  expect(buttonNamed("Sending enabled").disabled).toBe(true);
  h.enableApiRelay.mockImplementation(async () => {
    h.apiRelay.mockResolvedValue({ keyId: "relay-key" });
    h.sendingKeys.mockResolvedValue({ data: [
      { id: "pat_send", domainId: sender.id, prefix: "opsh_send", createdAt: "2026-01-01" },
      { id: "relay-key", domainId: sender.id },
    ] });
  });
  await act(async () => buttonNamed("Enable API relay").click());
  expect(h.enableApiRelay).toHaveBeenCalledWith("my-vps", sender.id);
  await act(async () => root.render(null));
  await render();
  h.disableApiRelay.mockImplementation(async () => h.apiRelay.mockResolvedValue({ keyId: null }));
  await act(async () => buttonNamed("Disable API relay").click());
  expect(h.disableApiRelay).toHaveBeenCalledWith("my-vps", sender.id);
  expect(buttonNamed("Enable API relay").disabled).toBe(false);
  expect(buttonNamed("Sending enabled").disabled).toBe(true);
});

it("switches the linked server between Cloud mail plans and clears the previous sender selection", async () => {
  h.linked = true;
  const business = "managed-mail-private";
  h.summary.mockImplementation(async id => id === business
    ? { plan: "business", sendingConfigured: false, sendingAllowance: 75000 }
    : { plan: "included", defaultProduct: "mailboxes", accountPlans: { mailboxes: "included" },
        sendingConfigured: false, sendingAllowance: 500,
        services: [{ id: business, placement: "dedicated", plan: "business" }] });
  const render = () => act(async () => root.render(
    <PlatformProvider selfHosted deployMode="selfhosted" authMode="local"><I18nProvider><ModalProvider>
      <InstanceSending serverId="local-vps" primaryDomain="local.test" webmailReady />
    </ModalProvider></I18nProvider></PlatformProvider>));
  h.query = "serverId=local-vps&tab=sending&senderView=list&domain=old.test";
  await render();
  const picker = container.querySelector<HTMLButtonElement>('[aria-label="Email plans"]')!;
  expect(picker.textContent).toContain("Shared");
  await act(async () => picker.click());
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.includes("Business"))!;
  await act(async () => option.click());
  const target = new URL(h.navigate.mock.lastCall![0], "https://selfhost.test");
  expect(target.searchParams.get("serverId")).toBe("local-vps");
  expect(target.searchParams.get("sendingServiceId")).toBe(business);
  expect(target.searchParams.has("senderView")).toBe(false);
  expect(target.searchParams.has("domain")).toBe(false);
  h.query = target.search.slice(1);
  await render();
  expect(h.summary).toHaveBeenCalledWith(business);
  expect(h.sendingScope).toHaveBeenCalledWith(business);
  expect(container.querySelector('[aria-label="Email plans"]')?.textContent).toContain("Business");
  h.query = "tab=sending&sendingServiceId=deleted-plan";
  await render();
  expect(container.textContent).not.toContain("Sender domains");
});


it("shows pack price and expiry before opening checkout and reuses the intent on retry", async () => {
  h.summary.mockResolvedValue({ plan: "team", sendingConfigured: true, sendingAllowance: 40000, service: null });
  h.sendingUsage.mockResolvedValue({ usedPeriod: 40000, reservedPeriod: 0, policy: { period: 40000 },
    recipientPacks: { centsPerThousand: 50, thousands: [2, 10, 50] } });
  h.sendingDomains.mockResolvedValue({ data: [], nextCursor: null });
  h.sendingKeys.mockResolvedValue({ data: [] });
  h.buyRecipientPack.mockRejectedValue(new Error("Checkout unavailable"));
  await renderView("mailView=sending");
  const trigger = buttonNamed("Extra sends");
  expect(container.textContent).not.toContain("$5.00");
  trigger.focus();
  await act(async () => trigger.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect([...dialog.querySelectorAll("article h3")].map(el => el.textContent)).toEqual([
    "2,000 sends", "10,000 sends", "50,000 sends",
  ]);
  expect(dialog.textContent).toContain("expire at the end of the current UTC month");
  expect(h.buyRecipientPack).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Buy", dialog.querySelector('article[aria-label="10,000 sends"]')!).click());
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Checkout unavailable");
  await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await act(async () => trigger.click());
  const reopened = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => buttonNamed("Buy", reopened.querySelector('article[aria-label="10,000 sends"]')!).click());
  await act(async () => buttonNamed("Buy", reopened.querySelector('article[aria-label="2,000 sends"]')!).click());
  const [first, retry, otherPack] = h.buyRecipientPack.mock.calls;
  expect(first).toEqual([10, expect.any(String)]);
  expect(retry).toEqual(first);
  expect(otherPack).toEqual([2, expect.any(String)]);
  expect(otherPack[1]).not.toBe(first[1]);
});
