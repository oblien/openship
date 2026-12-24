// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PRICING } from "@repo/core";
import type { BillingPendingCheckout, ManagementState, ServerDetail } from "@repo/contracts";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import { ApiError } from "@/lib/api/client";
import { BillingHome } from "./BillingHome";

const h = vi.hoisted(() => ({
  user: "owner-a",
  org: "org-a",
  cloud: "cloud-a",
  list: vi.fn(),
  management: vi.fn(),
  mail: vi.fn(),
  checkouts: vi.fn(),
  replace: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useRouter: () => ({ replace: h.replace }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: h.user }, session: { activeOrganizationId: h.org } } }),
}));
vi.mock("@/context/CloudResourceContext", () => ({ useCloudResourceKey: () => h.cloud }));
vi.mock("@/lib/api/system", () => ({ systemApi: { listServerDestinations: h.list, removeManagedServer: h.remove } }));
vi.mock("@/lib/api/managed-mail", () => ({ managedMailApi: { summary: h.mail } }));
vi.mock("@/lib/api/billing", () => ({ billingApi: { listCheckouts: h.checkouts } }));
vi.mock("@/lib/api/management", () => ({ managementApi: { get: h.management } }));

const space = (id: string, name: string, tier = "starter") =>
  ({
    id,
    name,
    connection: "cloud",
    isLocal: false,
    projectCount: 2,
    managed: {
      id: `subscription-${id}`,
      serverId: id,
      name,
      planTierId: tier,
      subscriptionStatus: "active",
      projectCount: 2,
      state: tier === "free" ? "needs_plan" : "running",
      operation: null,
      resources: tier === "free" ? null : { cpuCores: 2, memoryMb: 8192, diskMb: 32768 },
      createdAt: "2026-10-01T00:00:00Z",
    },
  }) as ServerDetail;
const freeManagement = (): ManagementState => ({
  pricing: PRICING.management,
  purchasesAvailable: true,
  cloudIncluded: false,
  active: false,
  connectedServers: 0,
  serverLimit: 0,
  pendingCheckout: false,
  subscription: null,
  change: null,
});
const paidManagement = (): ManagementState => ({
  ...freeManagement(),
  active: true,
  connectedServers: 2,
  serverLimit: 3,
  subscription: {
    plan: "priority",
    servers: 3,
    baseIncluded: false,
    priceCents: 2300,
    status: "active",
    periodEnd: "2026-12-01T00:00:00Z",
    cancelAtPeriodEnd: false,
  },
});
let host: HTMLDivElement, root: Root;
const render = () =>
  act(async () =>
    root.render(
      <I18nProvider>
        <BillingHome />
      </I18nProvider>,
    ),
  );
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.user = "owner-a";
  h.org = "org-a";
  h.cloud = "cloud-a";
  localStorage.clear();
  h.list.mockResolvedValue({ servers: [] });
  h.management.mockResolvedValue(freeManagement());
  h.mail.mockResolvedValue({ plan: null, service: null });
  h.checkouts.mockResolvedValue({ items: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("explains a workspace billing denial without offering retries or purchases", async () => {
  const denied = new ApiError(403, "Forbidden", { code: "BILLING_ACCESS_REQUIRED" });
  h.management.mockRejectedValue(denied);
  h.checkouts.mockRejectedValue(denied);
  await render();
  expect(host.textContent).toContain(baseDictionary.billing.unavailable.forbidden.title);
  expect(host.textContent).not.toContain(baseDictionary.billing.plansRoute.tryAgain);
  expect(host.textContent).not.toContain(baseDictionary.billing.hub.addPlan);
});

it("shows one card per Cloud space, a saved Manage subscription and an Add plan card", async () => {
  h.list.mockResolvedValue({
    servers: [
      space("production", "Production"),
      space("staging", "Staging"),
      { id: "customer-host", name: "External server" },
    ],
  });
  h.management.mockResolvedValue(paidManagement());
  await render();
  const production = host.querySelector('a[href="/resources?pool=production"]')!;
  expect(production.querySelector("h2")?.textContent).toBe("Starter");
  expect(production.textContent).toContain("8 GB");
  expect(production.textContent).toContain("2 projects");
  expect(host.querySelector('a[href="/resources?pool=staging"]')).not.toBeNull();
  const manage = host.querySelector('a[href="/billing/manage?organizationId=org-a"]')!;
  expect(manage.textContent).toContain("Priority");
  expect(manage.textContent).toContain("3 connected servers");
  expect(host.textContent).not.toContain("External server");
  expect(
    host.querySelector('a[href="/billing/plans?newServer=1&organizationId=org-a"]')?.textContent,
  ).toContain(baseDictionary.billing.hub.addPlan);
  expect(h.list).toHaveBeenCalledOnce();
  expect(h.management).toHaveBeenCalledOnce();
  expect(h.replace).not.toHaveBeenCalled();
});

it("distinguishes delayed processing from a retry without reporting a second payment due", async () => {
  const period = { paidThrough: "2026-11-01T00:00:00Z", deadline: "2026-11-03T00:00:00Z" };
  const manage = paidManagement();
  manage.subscription!.status = "past_due";
  manage.subscription!.renewalGrace = { phase: "processing", ...period };
  h.management.mockResolvedValue(manage);
  h.mail.mockResolvedValue({
    plan: "team", product: "mailboxes", service: null,
    subscriptionPlan: { plan: "team", product: "mailboxes", renewalGrace: { phase: "retrying", ...period } },
  });
  await render();
  const copy = baseDictionary.billing.serviceRenewal;
  const card = host.querySelector('a[href^="/billing/manage"]');
  expect(card?.getAttribute("href")).toBe("/billing/manage?organizationId=org-a");
  expect(card?.textContent).toContain(copy.processing);
  expect(card?.textContent).not.toContain(baseDictionary.billing.hub.reviewPayment);
  expect(host.querySelector('a[href^="/resources?product=email"]')?.textContent).toContain(copy.retrying);
  expect(host.textContent).not.toContain(baseDictionary.billing.hub.paymentRequired);
});

it("links to payment review when Manage is retrying even if the subscription still says active", async () => {
  const manage = paidManagement();
  manage.subscription!.renewalGrace = {
    phase: "retrying", paidThrough: "2026-11-01T00:00:00Z", deadline: "2026-11-03T00:00:00Z",
  };
  h.management.mockResolvedValue(manage);
  await render();
  const card = host.querySelector('a[href^="/billing/manage"]');
  expect(card?.getAttribute("href")).toBe("/billing/manage?tab=payment&organizationId=org-a");
  expect(card?.textContent).toContain(baseDictionary.billing.serviceRenewal.retrying);
  expect(card?.textContent).toContain(baseDictionary.billing.hub.reviewPayment);
  expect(card?.textContent).not.toContain(baseDictionary.billing.hub.paymentRequired);
});

const trialManagement = (days: number): ManagementState => ({
  ...freeManagement(), active: true, serverLimit: 3,
  trial: { status: "active", endsAt: new Date(Date.now() + days * 86_400_000).toISOString() },
});

it("keeps paid plan selection available from day one without opening a reminder", async () => {
  h.management.mockResolvedValue(trialManagement(25));
  await render();
  const link = host.querySelector('a[href="/billing/manage?organizationId=org-a"]');
  expect(link?.textContent).toContain("Basic trial ends");
  expect(link?.textContent).toContain(baseDictionary.billing.onboarding.choosePlan);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("offers plans in the final week and remembers dismissal per customer and organization", async () => {
  h.management.mockResolvedValue(trialManagement(7));
  const dialog = () => document.querySelector('[role="dialog"]');
  await render();
  expect(dialog()?.textContent).toContain(baseDictionary.billing.managementPlans.trialReminder);
  expect(dialog()?.querySelector("a")?.getAttribute("href")).toBe("/billing/manage?organizationId=org-a");
  await act(async () => dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();
  h.org = "org-b";
  await render();
  expect(dialog()?.querySelector("a")?.getAttribute("href")).toBe("/billing/manage?organizationId=org-b");
  await act(async () => dialog()!.querySelector("button")!.click());
  h.org = "org-a";
  await render();
  expect(dialog()).toBeNull();
  h.user = "owner-b";
  await render();
  expect(dialog()).not.toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
});

it.each([
  ["expired", { ...trialManagement(-1), active: false }],
  ["checkout", { ...trialManagement(2), pendingCheckout: true }],
  ["disabled purchases", { ...trialManagement(2), purchasesAvailable: false }],
  ["covered", { ...trialManagement(2), cloudIncluded: true }],
  ["subscribed", { ...trialManagement(2), subscription: paidManagement().subscription }],
  ["past deadline", trialManagement(0)],
] as const)("suppresses the Manage reminder for %s", async (_, state) => {
  h.management.mockResolvedValue(state);
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("does not cover a pending payment with a trial prompt", async () => {
  h.management.mockResolvedValue(trialManagement(3));
  h.checkouts.mockResolvedValue({ items: [pendingPayment()] });
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps the reminder out of dedicated mail checkout recovery", async () => {
  h.management.mockResolvedValue(trialManagement(2));
  h.mail.mockResolvedValue({ services: [{ id: "mail-1", placement: "dedicated", pendingCheckout: true }] });
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("does not invent a separate purchased subscription for included Basic management", async () => {
  h.list.mockResolvedValue({ servers: [space("production", "Production")] });
  h.management.mockResolvedValue({
    ...freeManagement(),
    cloudIncluded: true,
    active: true,
    serverLimit: 2,
  });
  await render();
  expect(host.querySelector('a[href*="/billing/manage"]')).toBeNull();
  expect(host.querySelector('a[href="/resources?pool=production"]')).not.toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
});

it("keeps connected provider billing accessible even with only unpaid drafts", async () => {
  h.list.mockResolvedValue({ servers: [space("draft", "Unpaid draft", "free")] });
  await render();
  expect(h.replace).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Unpaid draft");
  expect(host.querySelector('a[href="/billing/providers"]')).not.toBeNull();
  expect(host.querySelector('a[href="/billing/plans?newServer=1&organizationId=org-a"]')).not.toBeNull();
});

it("waits for both inventories before deciding an account has no purchased plans", async () => {
  let finish!: (value: ManagementState) => void;
  h.management.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  expect(h.replace).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => finish(paidManagement()));
  expect(host.textContent).toContain("Priority");
  expect(h.replace).not.toHaveBeenCalled();
});

it("waits for the Cloud inventory before showing plan and provider options", async () => {
  let finish!: (value: { servers: ServerDetail[] }) => void;
  h.list.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  expect(h.replace).not.toHaveBeenCalled();
  await act(async () => finish({ servers: [] }));
  expect(h.replace).not.toHaveBeenCalled();
  expect(host.querySelector('a[href="/billing/plans?newServer=1&organizationId=org-a"]')).not.toBeNull();
  expect(host.querySelector('a[href="/billing/providers"]')).not.toBeNull();
});

it("keeps inventory failures distinct from an empty account and retries the same reads", async () => {
  h.list.mockRejectedValueOnce(new Error("Inventory unavailable"));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Inventory unavailable");
  expect(h.replace).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.replace).not.toHaveBeenCalled();
  expect(host.querySelector('a[href="/billing/plans?newServer=1&organizationId=org-a"]')).not.toBeNull();
  expect(host.querySelector('a[href="/billing/providers"]')).not.toBeNull();
});

it("discards the previous account's cards immediately and ignores late inventory responses", async () => {
  let finishOld!: (value: { servers: ServerDetail[] }) => void;
  h.list.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOld = resolve;
    }),
  );
  await render();
  h.user = "owner-b";
  h.org = "org-b";
  h.list.mockResolvedValue({ servers: [space("new", "New account space")] });
  await render();
  await act(async () => finishOld({ servers: [space("private-old", "Private old space")] }));
  expect(host.textContent).not.toContain("Private old space");
  expect(host.querySelector('a[href="/resources?pool=new"]')).not.toBeNull();
  expect(host.querySelector('a[href="/resources?pool=private-old"]')).toBeNull();
  expect(
    host.querySelector('a[href="/billing/plans?newServer=1&organizationId=org-b"]'),
  ).not.toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
});

const pendingPayment = (
  server = space("draft", "Pending production", "free"),
): BillingPendingCheckout => ({
  id: "payment-one",
  checkoutId: "cs-one",
  server: server.managed!,
  kind: "subscription",
  name: "Pro monthly",
  amountCents: 4700,
  currency: "usd",
  interval: "monthly",
  state: "open",
  canResume: true,
  canCancel: true,
});
it("offers confirmed removal for empty spaces with no pending payment", async () => {
  const empty = space("expired", "Production", "free");
  empty.projectCount = empty.managed!.projectCount = 0;
  const paying = space("paying", "Production", "free");
  paying.projectCount = paying.managed!.projectCount = 0;
  h.list.mockResolvedValueOnce({ servers: [empty, paying] }).mockResolvedValue({ servers: [paying] });
  h.checkouts.mockResolvedValue({ items: [pendingPayment(paying)] });
  h.remove.mockResolvedValue({ ...empty.managed, state: "deleting" });

  await render();
  const disclosure = host.querySelector("details")!;
  expect(disclosure.textContent).toContain("Unused Cloud spaces (1)");
  expect(disclosure.querySelectorAll("li")).toHaveLength(1);
  expect(host.querySelector('a[href="/resources?pool=paying&tab=payment"]')).not.toBeNull();
  expect(h.replace).not.toHaveBeenCalled();

  await act(async () => disclosure.querySelector("button")!.click());
  expect(h.remove).not.toHaveBeenCalled();
  const confirm = [...disclosure.querySelectorAll("button")].find(
    button => button.textContent === baseDictionary.billing.workspaces.confirmDelete,
  )!;
  await act(async () => confirm.click());
  expect(h.remove).toHaveBeenCalledExactlyOnceWith("expired", {
    confirmDelete: true, idempotencyKey: expect.any(String),
  });
  expect(host.querySelector("details")).toBeNull();
});

it("shows unpaid drafts as pending plan cards instead of redirecting to purchases", async () => {
  const pending = pendingPayment();
  h.checkouts.mockResolvedValue({ items: [pending] });
  await render();
  const card = host.querySelector('a[href="/resources?pool=draft&tab=payment"]')!;
  expect(card.querySelector("h2")?.textContent).toBe("Pro monthly");
  expect(card.textContent).toContain("$47.00");
  expect(card.textContent).toContain(baseDictionary.billing.hub.paymentRequired);
  expect(host.querySelector('a[href*="/billing/payment"]')).toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
});
it("adds payment attention to the existing plan card without duplicating it", async () => {
  const server = space("production", "Production");
  h.list.mockResolvedValue({ servers: [server] });
  h.checkouts.mockResolvedValue({
    items: [pendingPayment(server), { ...pendingPayment(server), id: "payment-two" }],
  });
  await render();
  expect(host.querySelectorAll('a[href^="/resources?pool=production"]')).toHaveLength(1);
  expect(host.querySelector('a[href="/resources?pool=production&tab=payment"]')).not.toBeNull();
});
it("does not show a charge or a pending-payment badge when the provider could not confirm payment status", async () => {
  h.checkouts.mockResolvedValue({
    items: [{ ...pendingPayment(), state: "unavailable", canResume: false, canCancel: false }],
  });
  await render();
  const card = host.querySelector('a[href="/resources?pool=draft&tab=payment"]')!;
  expect(card.textContent).toContain(baseDictionary.billing.pendingPayments.states.unavailable);
  expect(card.textContent).not.toContain(baseDictionary.billing.hub.paymentPending);
  expect(card.textContent).not.toContain("$47.00");
});
it("keeps a confirmed payment visible when another lookup for the same plan fails", async () => {
  const first = pendingPayment();
  h.checkouts.mockResolvedValue({
    items: [
      { ...first, state: "unavailable", canResume: false, canCancel: false },
      { ...first, id: "payment-two", checkoutId: "cs-two", amountCents: 2400 },
    ],
  });
  await render();
  const card = host.querySelector('a[href="/resources?pool=draft&tab=payment"]')!;
  expect(card.textContent).toContain(baseDictionary.billing.hub.paymentRequired);
  expect(card.textContent).toContain("$24.00");
  expect(card.textContent).not.toContain("$47.00");
});
it("keeps an overdue renewal visible without displaying an unconfirmed checkout amount", async () => {
  const server = space("production", "Production");
  server.managed!.subscriptionStatus = "past_due";
  h.list.mockResolvedValue({ servers: [server] });
  h.checkouts.mockResolvedValue({
    items: [{ ...pendingPayment(server), state: "unavailable", canResume: false, canCancel: false }],
  });
  await render();
  const card = host.querySelector('a[href="/resources?pool=production&tab=payment"]')!;
  expect(card.textContent).toContain(baseDictionary.billing.hub.paymentRequired);
  expect(card.textContent).not.toContain("$47.00");
});
it("waits for unfinished-payment inventory before deciding an account is empty", async () => {
  let finish!: (value: { items: BillingPendingCheckout[] }) => void;
  h.checkouts.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  expect(h.replace).not.toHaveBeenCalled();
  await act(async () => finish({ items: [pendingPayment()] }));
  expect(h.replace).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Pro monthly");
});
it("keeps payment lookup failures distinct from an empty account", async () => {
  h.checkouts.mockRejectedValue(new Error("Payments unavailable"));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Payments unavailable");
  expect(h.replace).not.toHaveBeenCalled();
});
it("keeps an unfinished Manage purchase as a plan card before a subscription exists", async () => {
  h.management.mockResolvedValue({ ...freeManagement(), pendingCheckout: true });
  await render();
  const card = host.querySelector('a[href="/billing/manage?tab=payment&organizationId=org-a"]')!;
  expect(card.textContent).toContain(baseDictionary.billing.hub.paymentRequired);
  expect(h.replace).not.toHaveBeenCalled();
});
it("keeps renewal payment recovery on the existing plan", async () => {
  const server = space("production", "Production");
  server.managed!.subscriptionStatus = "past_due";
  h.list.mockResolvedValue({ servers: [server] });
  await render();
  expect(
    host.querySelector('a[href="/resources?pool=production&tab=payment"]')?.textContent,
  ).toContain(baseDictionary.billing.hub.paymentRequired);
});

it("matches an existing linked plan through its canonical Cloud reference without adding another card", async () => {
  const local = space("local-production", "Production");
  local.cloudReference = {
    serverId: "remote-production",
    workspaceId: "subscription-remote-production",
  };
  h.list.mockResolvedValue({ servers: [local] });
  h.checkouts.mockResolvedValue({
    items: [pendingPayment(space("remote-production", "Cloud production"))],
  });
  await render();
  expect(host.querySelectorAll('a[href^="/resources?pool="]')).toHaveLength(1);
  expect(
    host.querySelector('a[href="/resources?pool=local-production&tab=payment"]')?.textContent,
  ).toContain(baseDictionary.billing.hub.paymentRequired);
});

it.each([
  ["pending", { pendingPlan: "team" }, baseDictionary.emails.cloudClient.resumeCheckout],
  ["active", { plan: "team" }, baseDictionary.billing.hub.active],
] as const)("lists a %s email-only plan in the billing inventory", async (state, plan, action) => {
  h.mail.mockResolvedValue({ service: null, ...plan });
  await render();
  const card = host.querySelector<HTMLAnchorElement>(state === "active" ? 'a[href^="/resources?product=email"]' : 'a[href^="/billing/plans?product=email"]');
  expect(new URL(card!.href).searchParams.get("organizationId")).toBe("org-a");
  expect(card?.textContent).toContain("OpenShip Mail");
  expect(card?.textContent).toContain("Team");
  expect(card?.textContent).toContain(action);
  expect(h.replace).not.toHaveBeenCalled();
});

it.each([undefined, "private-mail"])("opens the dedicated grant separately from shared mail (service %s)", async serviceId => {
  h.mail.mockResolvedValue({ plan: "included", service: { id: "shared-mail", placement: "standard" },
    reservedGrant: { plan: "business", serviceId } });
  await render();
  const shared = host.querySelector('a[href="/resources?product=email&organizationId=org-a"]');
  const privatePlan = host.querySelector<HTMLAnchorElement>('a[href^="/emails?"]')!;
  expect(shared?.textContent).toContain("Included with compute");
  expect(privatePlan.textContent).toContain("Business");
  expect(privatePlan.textContent).toContain(baseDictionary.billing.hub.active);
  const target = new URL(privatePlan.href).searchParams;
  expect(target.get("organizationId")).toBe("org-a");
  expect(target.get("serviceId")).toBe(serviceId ?? null);
  expect(target.get("mailView")).toBe(serviceId ? null : "dedicated");
});

it("keeps the owned account and each dedicated purchase distinct when checkout is pending", async () => {
  h.mail.mockResolvedValue({ plan: "business", product: "mailboxes", pendingPlan: "scale", services: [
    { id: "engine-a", plan: "team", storageGB: 100 },
    { id: "engine-b", plan: "team", storageGB: 250, pendingCheckout: true },
  ] });
  await render();
  const links = Array.from(host.querySelectorAll("a"));
  const card = (query: string) => links.find(link => link.getAttribute("href") === query);
  expect(card("/resources?product=email&organizationId=org-a")?.textContent).toContain("Active");
  expect(card("/resources?product=email&serviceId=engine-a&organizationId=org-a")?.textContent).toContain("View plan");
  const pending = links.find(link => new URL(link.href).searchParams.get("storageGB") === "250");
  expect(pending?.pathname).toBe("/billing/plans");
  expect(pending?.textContent).toContain(baseDictionary.emails.cloudClient.resumeCheckout);
});
