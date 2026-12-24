// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managementPricing, PRICING, pricingUi, resolvePlan, type CustomServerResources, type PlanTierId } from "@repo/core";
import type { ManagementState, BillingCustomQuote, BillingSubscription, CloudWorkspaceSummary } from "@repo/contracts";
import { I18nProvider } from "@/components/i18n-provider";
import { PlatformProvider } from "@/context/PlatformContext";
import { ModalProvider } from "@/context/ModalContext";
import { SidebarLayoutProvider, useSidebarLayout } from "@/context/SidebarLayoutContext";
import { useSidebarCollapse } from "@/hooks/useSidebarCollapse";
import { baseDictionary } from "@/i18n";
import { BillingPlanSummary } from "@/app/(dashboard)/billing/_components/billing-shared";
import { CloudPlanPicker as BillingPlansRoute } from "./CloudPlanPicker";
import { BillingPurchaseContent } from "@/app/(dashboard)/billing/_components/BillingPurchaseContent";
import { BillingHeader } from "@/app/(dashboard)/billing/_components/BillingHeader";
import { ManagedServerPurchase } from "@/components/servers/managed/ManagedServerPurchase";
import { ManagedServerSetup } from "@/components/servers/ServerAcquisition";
import { useAddServerModal } from "@/components/servers/add-server-modal";
import { BillingWorkspaceProvider } from "./BillingWorkspaceContext";
import { CloudPlanPicker } from "./CloudPlanPicker";
import { CloudPurchaseProvider, CloudPurchaseTabs } from "./CloudPurchaseContext";
import type { ApiPlan } from "./PricingCards";
import type { BillingState } from "@/lib/api/billing";
import { ApiError } from "@/lib/api/client";

const h = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), create: vi.fn(), available: vi.fn(), connect: vi.fn(), readServer: vi.fn(), selected: vi.fn(), remove: vi.fn(),
  user: "user-a", org: "org-a", connected: true, sessionPending: false,
}));
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), api: { get: h.get, post: h.post } }));
vi.mock("@/lib/api/system", () => ({ systemApi: { createManagedServer: h.create, availableManagedServers: h.available, connectManagedServer: h.connect, getServerById: h.readServer, removeManagedServer: h.remove } }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ isPending: h.sessionPending, data: { user: { id: h.user }, session: { activeOrganizationId: h.org } } }) }));
vi.mock("@/context/CloudContext", () => ({ useCloud: () => ({ connected: h.connected, startConnect: vi.fn() }) }));
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useSearchParams: () => new URL(window.location.href).searchParams, useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const copy = baseDictionary.billing;
const plans: ApiPlan[] = (["hobby", "starter", "pro", "team", "enterprise"] as const).map(id => {
  const source = resolvePlan(id);
  return { ...source, features: [...source.features], resourceLimits: source.oblienLimits,
    listPrice: { monthly: source.price.monthly }, effectivePrice: { monthly: source.price.monthly }, campaign: null };
});
const offer = (id: PlanTierId) => plans.find(plan => plan.id === id)!;
const catalog = { data: { plans, custom: PRICING.custom, ui: pricingUi("en"), annual: { enabled: false, monthsFree: 0 } } };
const subscription = (tier: PlanTierId): BillingSubscription => ({
  tier, configuration: "preset", status: "active", interval: "monthly", offerReference: `saved-${tier}`,
  currentPeriod: { start: "2026-10-01T00:00:00Z", end: "2026-11-01T00:00:00Z" },
  cancelAtPeriodEnd: false, canceledAt: null,
});
const server: CloudWorkspaceSummary = {
  id: "cws-new", serverId: "server-new", name: "Production", planTierId: "free", subscriptionStatus: "active",
  state: "needs_plan", projectCount: 0, operation: null, resources: null, createdAt: "2026-10-01T00:00:00Z",
};
function customQuote(resources: CustomServerResources): BillingCustomQuote {
  return { basePlanTierId: "team", reference: `quoted-${resources.cpuCores}-${resources.memoryMb}-${resources.diskGb}`,
    resources: { cpuCores: resources.cpuCores, memoryMb: resources.memoryMb, diskGb: resources.diskGb }, priceCents: 11900 + (resources.cpuCores - 8) * 600, currency: "usd", billingMode: "monthly", monthlyCredits: null,
    breakdown: { basePriceCents: 11900, cpuCents: (resources.cpuCores - 8) * 600, memoryCents: 0, diskCents: 0 } };
}
let management: ManagementState;
let root: Root;
let host: HTMLDivElement;
function SidebarState() {
  const { autoCollapse } = useSidebarLayout();
  const { collapsed } = useSidebarCollapse("plans", autoCollapse);
  return <output aria-label="Desktop sidebar">{collapsed ? "collapsed" : "expanded"}</output>;
}
const sidebarState = () => host.querySelector('output[aria-label="Desktop sidebar"]')?.textContent;
const render = (node: ReactNode, selfHosted = false) => act(async () => root.render(
  <I18nProvider><PlatformProvider selfHosted={selfHosted}>
    <SidebarLayoutProvider><SidebarState />{node}</SidebarLayoutProvider>
  </PlatformProvider></I18nProvider>,
));
// The Yearly button also carries its "Save N%" badge; match the button by its own label.
const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent?.trim().replace(/Save (up to )?\d+%$/, "") === label);
const click = (label: string) => act(async () => {
  const button = buttons(label)[0]; expect(button, label).toBeDefined(); button!.click();
});
const planNames = () => [...host.querySelectorAll("article h3")].map(heading => heading.textContent);
function input(label: string) {
  const field = [...host.querySelectorAll("label")].find(node => node.textContent?.includes(label));
  return field?.querySelector("input") ?? document.getElementById(field?.htmlFor ?? "") as HTMLInputElement | null;
}
async function edit(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const flushQuote = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
function picker(tier: PlanTierId, extra: Partial<React.ComponentProps<typeof CloudPlanPicker>> = {}) {
  return <CloudPlanPicker workspaceId="cws-production" currentPlan={tier} currentOffer={offer(tier)}
    subscription={subscription(tier)} billingEnabled canChangeSubscription {...extra} />;
}

function AddServerFromProject() {
  const addServer = useAddServerModal();
  return <><input aria-label="Project name" defaultValue="Keep this project" /><button onClick={() => addServer(h.selected)}>Add a destination</button></>;
}

beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.user = "user-a"; h.org = "org-a"; h.connected = true; h.sessionPending = false;
  window.location.href = "http://localhost:3000/";
  sessionStorage.clear();
  management = { pricing: PRICING.management, purchasesAvailable: true, cloudIncluded: false,
    active: false, serverLimit: 0, connectedServers: 0, pendingCheckout: false, subscription: null, change: null };
  h.get.mockImplementation(async (path, options) => path === "billing/checkouts" ? { data: { items: [] } } : path === "/billing/manage" ? { data: management } : path.endsWith("/quote")
    ? { data: customQuote(options.params) } : catalog);
  h.create.mockResolvedValue(server);
  h.readServer.mockResolvedValue({ id: server.serverId, name: server.name, managed: server });
  h.available.mockResolvedValue({ servers: [] });
  h.post.mockResolvedValue({ data: { checkoutUrl: "https://checkout.stripe.com/new-server" } });
  vi.spyOn(window, "open").mockReturnValue(null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("Manage purchase tab", () => {
  const billing = () => <CloudPurchaseProvider management tabs="header" scopeKey={`${h.user}:${h.org}`}>
    <BillingHeader /><CloudPurchaseTabs />
    <BillingPurchaseContent><BillingPlansRoute currentPlan="free" subscription={null} workspaceId="cws-production" billingEnabled /></BillingPurchaseContent>
  </CloudPurchaseProvider>;
  const panel = () => {
    const tab = buttons(copy.purchase.manage)[0]!;
    return document.getElementById(tab.getAttribute("aria-controls")!)!;
  };

  it("offers Cloud plans and Manage and loads its shared subscription view only when selected", async () => {
    await render(billing());
    expect([...host.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual([
      copy.purchase.monthly, copy.purchase.manage,
    ]);
    expect(planNames()).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    expect(h.get.mock.calls.some(([path]) => path === "/billing/manage")).toBe(false);
    expect(host.querySelector('a[href="/billing/manage"]')).toBeNull();
    await click(copy.purchase.manage);
    expect(panel().hidden).toBe(false);
    expect(panel().textContent).toContain("$5/mo");
    expect(panel().textContent).toContain("3 connected servers");
    expect(host.querySelector("h1")?.textContent).toBe(copy.purchase.manage);
    expect(panel().textContent).not.toContain("OpenShip Manage");
    expect(h.get.mock.calls.filter(([path]) => path === "/billing/manage")).toHaveLength(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(sidebarState()).toBe("expanded");
  });

  it("switches the Manage interval from the product tabs without leaking controls across products", async () => {
    management.pricing = managementPricing(true);
    await render(billing());
    await click(copy.purchase.manage);
    const bar = host.querySelector('[role="tablist"]')!.closest("fieldset")!;
    const yearly = buttons(copy.pricing.annual);
    expect(yearly).toHaveLength(1);
    expect(bar.contains(yearly[0]!)).toBe(true);
    expect(yearly[0]!.textContent).toContain("Save 17%");
    await click(copy.pricing.annual);
    expect(panel().textContent).toContain("$50/year");
    await click(copy.pricing.monthly);
    expect(panel().textContent).toContain("$5/mo");
    await click(copy.purchase.monthly);
    expect(bar.querySelector('[role="group"]')).toBeNull();
    expect(host.querySelector("header")?.contains(buttons(copy.custom.name)[0]!)).toBe(true);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("preserves Custom input and hides Cloud controls while Manage is open", async () => {
    vi.useFakeTimers();
    await render(billing());
    await click(copy.custom.name); await flushQuote();
    await edit(input(copy.custom.cpu)!, "3"); await flushQuote();
    await click(copy.purchase.manage);
    expect(buttons(copy.custom.name)).toHaveLength(0);
    expect(input(copy.custom.cpu)?.closest("[hidden]")).not.toBeNull();
    await click(copy.managementPlans.computeAction);
    expect(panel().hidden).toBe(true);
    expect(input(copy.custom.cpu)?.value).toBe("3");
    expect(buttons(copy.custom.name)[0]?.closest("[hidden]")).toBeNull();
  });

  it("only offers the trial for the included Basic server count", async () => {
    management.trial = { status: "eligible" };
    await render(billing());
    await click(copy.purchase.manage);
    const choose = (plan: string) => act(async () => {
      panel().querySelector<HTMLInputElement>('input[type="radio"][value="' + plan + '"]')!.click();
    });
    await choose("priority");
    expect(buttons(copy.managementPlans.startTrial)).toHaveLength(0);
    await choose("basic");
    expect(buttons(copy.managementPlans.startTrial)).toHaveLength(1);
    const count = input(copy.managementPlans.serverCount)!;
    await edit(count, "4");
    expect(buttons(copy.managementPlans.startTrial)).toHaveLength(0);
    await edit(count, "3");
    expect(buttons(copy.managementPlans.startTrial)).toHaveLength(1);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("only starts a Basic trial on request and keeps paid checkout separate", async () => {
    management.trial = { status: "eligible" };
    await render(billing());
    await click(copy.purchase.manage);
    expect(panel().textContent).toContain(copy.managementPlans.trialOffer);
    expect(h.post).not.toHaveBeenCalled();
    const endsAt = "2027-01-23T11:20:00Z";
    h.post.mockImplementationOnce(async () => {
      management = { ...management, active: true, serverLimit: 3, trial: { status: "active", endsAt } };
      return { data: management };
    });
    await click(copy.managementPlans.startTrial);
    expect(h.post).toHaveBeenCalledExactlyOnceWith("/billing/manage/trial", undefined);
    expect(buttons(copy.managementPlans.startTrial)).toHaveLength(0);
    expect(panel().textContent).toContain(copy.managementPlans.trialHint);
    expect(panel().textContent).toContain("2027");
    expect(panel().textContent).toContain("Subscribe to Basic");
    expect(panel().textContent).toContain(copy.managementPlans.trialPayment);
    expect(panel().querySelector('a[href="/servers/new"]')).not.toBeNull();
    expect(h.create).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it.each(["basic", "priority"] as const)("lets a trial customer pay early for %s through normal checkout", async plan => {
    management = {
      ...management, active: true, serverLimit: 3, pricing: managementPricing(true),
      trial: { status: "active", endsAt: new Date(Date.now() + 86_400_000).toISOString() },
    };
    await render(billing());
    await click(copy.purchase.manage);
    if (plan === "priority") {
      await click(copy.pricing.annual);
      await act(async () => panel().querySelector<HTMLInputElement>('input[type="radio"][value="priority"]')!.click());
    }
    expect(h.post).not.toHaveBeenCalled();
    expect(panel().textContent).toContain(copy.managementPlans.trialPayment);
    h.post.mockResolvedValueOnce({ data: { url: "https://checkout.stripe.com/manage" } });
    await click("Subscribe to " + copy.managementPlans[plan]);
    expect(h.post).toHaveBeenCalledExactlyOnceWith("/billing/manage/checkout", {
      plan, servers: plan === "priority" ? 5 : 3, idempotencyKey: expect.any(String),
      ...(plan === "priority" && { interval: "annual" }),
    });
  });

  it("uses the existing management checkout and blocks switching until it settles", async () => {
    await render(billing()); await click(copy.purchase.manage);
    let finish!: (value: unknown) => void;
    h.post.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await click("Continue to checkout");
    expect(h.post).toHaveBeenCalledExactlyOnceWith("/billing/manage/checkout", {
      servers: 3, plan: "basic", idempotencyKey: expect.any(String),
    });
    expect(buttons(copy.purchase.monthly)[0]?.closest("fieldset")?.disabled).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
    await act(async () => finish({ data: { quoteId: "manage-quote", monthlyCents: 500, amountDueNow: 500 } }));
    expect(panel().textContent).toContain("Review your change");
    expect(buttons(copy.purchase.monthly)[0]?.closest("fieldset")?.disabled).toBe(false);
  });

  it("resets the view on an organization change and ignores the previous account's late response", async () => {
    let finish!: (value: unknown) => void;
    h.get.mockImplementation(path => path === "/billing/manage" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(catalog));
    await render(billing()); await click(copy.purchase.manage);
    h.org = "org-b";
    await render(billing());
    expect(buttons(copy.purchase.monthly)[0]?.getAttribute("aria-selected")).toBe("true");
    await act(async () => finish({ data: { ...management, connectedServers: 77 } }));
    expect(panel().textContent).not.toContain("77");
    expect(panel().hidden).toBe(true);
  });

  it("keeps Manage usable when the compute catalog is unavailable", async () => {
    h.get.mockImplementation(path => path === "/billing/manage" ? Promise.resolve({ data: management }) : Promise.reject(new Error("Cloud unavailable")));
    await render(billing()); await click(copy.purchase.manage);
    expect(panel().textContent).toContain("Continue to checkout");
    expect(panel().hidden).toBe(false);
  });

  it("does not add a management choice to the deployment or server-acquisition picker", async () => {
    await render(<ManagedServerPurchase preserveProject />);
    expect(buttons(copy.purchase.manage)).toHaveLength(0);
    expect(h.get.mock.calls.some(([path]) => path === "/billing/manage")).toBe(false);
  });
});

describe("referral checkout handoff", () => {
  const code = "AF-0123456789";
  const referral = { code, name: "Community", productId: "vm_compute", planId: null,
    discountBps: 500, durationMonths: 12, expiresAt: null, minimumMonthlyCents: 1000 };
  const purchase = () => <ManagedServerPurchase requestedPlanId="starter" initialReferralCode={code} autoCheckout />;

  it.each(["explicit", "deploy-link"])("waits for verified terms then checks out with the %s referral", async (source) => {
    window.location.href = `http://localhost:3000/deploy/b3duZXIvcmVwbw?destination=cloud&ref=${code}`;
    let resolve!: (value: unknown) => void;
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === `referrals/${code}` ? new Promise(r => { resolve = r; }) : ordinary(path, options));
    await render(source === "explicit" ? purchase() : <ManagedServerPurchase requestedPlanId="starter" autoCheckout preserveProject />);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(h.get).toHaveBeenCalledWith(`referrals/${code}`);
    await act(async () => resolve({ data: referral }));
    if (source === "deploy-link") await click("Choose Starter");
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({
      workspaceId: server.id, planTierId: "starter", referralCode: code,
    }));
  });

  it("shows discounts only on eligible plans and intervals, then restores prices when the code is removed", async () => {
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === `referrals/${code}`
      ? Promise.resolve({ data: { ...referral, discountBps: 1000,
        eligiblePlans: [{ planId: "vm:1:4096:50", intervals: ["annual"] }] } })
      : path === "billing/plans?locale=en" ? Promise.resolve({ data: { ...catalog.data, annual: { enabled: true, monthsFree: 0 } } })
      : ordinary(path, options));
    await render(<ManagedServerPurchase initialReferralCode={code} />);
    const card = (name: string) => host.querySelector(`article[aria-label="${name}"]`)!;
    expect(card("Hobby").querySelector("s")).toBeNull();
    await click("Yearly");
    expect(card("Hobby").querySelector("[data-plan-price]")?.textContent).toBe("$108");
    expect(card("Hobby").querySelector("s")?.textContent).toBe("$120");
    expect(card("Starter").querySelector("s")).toBeNull();
    await click("Monthly");
    expect(card("Hobby").querySelector("s")).toBeNull();
    await click("Yearly");
    expect(card("Hobby").querySelector("s")?.textContent).toBe("$120");
    await click(baseDictionary.referrals.remove);
    expect(card("Hobby").querySelector("s")).toBeNull();
    expect(card("Hobby").querySelector("[data-plan-price]")?.textContent).toBe("$120");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("does not silently charge full price when the referral is unavailable", async () => {
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === `referrals/${code}` ? Promise.reject(new Error("Referral expired")) : ordinary(path, options));
    await render(purchase());
    expect(host.textContent).toContain("Referral expired");
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
    await click(baseDictionary.referrals.remove);
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.not.objectContaining({ affiliateCode: expect.anything() }));
  });
});

describe("annual Cloud purchases", () => {
  beforeEach(() => {
    h.get.mockImplementation(async (path, options) => {
      if (path === "billing/checkouts") return { data: { items: [] } };
      if (path.endsWith("/quote")) {
        const annual = options.params.interval === "annual";
        return { data: { ...customQuote(options.params), reference: annual ? "quote-annual" : "quote-monthly",
          interval: options.params.interval, priceCents: annual ? 118800 : 11900 } };
      }
      return { data: { ...catalog.data, annual: { enabled: true, monthsFree: 2 } } };
    });
  });
  const purchase = () => <CloudPlanPicker currentPlan="free" subscription={null} workspaceId="cws-production" billingEnabled />;

  it.each(["annual", "monthly"] as const)("preserves a website %s selection through server creation and checkout", async requestedInterval => {
    await render(<ManagedServerPurchase requestedPlanId="starter" requestedInterval={requestedInterval} autoCheckout />);
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({
      planTierId: "starter", interval: requestedInterval, workspaceId: server.id,
    }));
  });

  it("does not silently purchase monthly when the requested annual offer is disabled", async () => {
    h.get.mockResolvedValue(catalog);
    await render(<ManagedServerPurchase requestedPlanId="starter" requestedInterval="annual" autoCheckout />);
    expect(host.textContent).toContain(copy.plansRoute.requestedPlanUnavailable);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("defaults to monthly, shows full yearly prices with savings, and submits the selected interval", async () => {
    await render(purchase());
    expect(buttons(copy.pricing.monthly)[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("article [data-plan-price]")?.textContent).toBe("$12");
    expect(buttons(copy.pricing.annual)[0]?.textContent).toContain("Save 17%");
    await click(copy.pricing.annual);
    expect(host.querySelector("article [data-plan-price]")?.textContent).toBe("$120");
    expect(host.querySelector("article")?.textContent).toContain(pricingUi("en").perYear);
    expect(host.querySelector("article")?.textContent).toContain("$10/mo, billed yearly");
    // The big price keeps its yearly suffix; only the note gives the per-month equivalent.
    expect(host.querySelector("article [data-plan-price]")?.nextElementSibling?.textContent).toBe(pricingUi("en").perYear);
    expect(host.querySelector("article")?.textContent).not.toContain("$120 billed yearly");
    await click(copy.pricing.monthly);
    expect(host.querySelector("article [data-plan-price]")?.textContent).toBe("$12");
    expect(host.querySelector("article")?.textContent).not.toContain("billed yearly");
    await click(copy.pricing.annual);
    await click("Choose Hobby");
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({
      planTierId: "hobby", interval: "annual", workspaceId: "cws-production",
    }));
  });
  it("invalidates Custom quotes when switching intervals and submits the selected annual quote", async () => {
    vi.useFakeTimers();
    await render(purchase()); await click(copy.pricing.monthly); await click(copy.custom.name); await flushQuote();
    await click(copy.pricing.annual);
    expect(host.querySelector('form button[type="submit"]')?.hasAttribute("disabled")).toBe(true);
    expect(h.post).not.toHaveBeenCalled();
    await flushQuote();
    expect(host.querySelector("aside .text-3xl")?.textContent).toBe("$1,188");
    expect(host.querySelector("aside")?.textContent).toContain(copy.custom.yearlyTotal);
    expect(host.querySelector("aside")?.textContent).toContain(pricingUi("en").perYear);
    expect(host.querySelector("aside")?.textContent).toContain("Save 17%");
    expect(host.querySelector("aside")?.textContent).toContain("Yearly extras: $60/vCPU");
    expect(host.querySelector("aside")?.textContent).not.toContain("Monthly");
    await act(async () => host.querySelector<HTMLFormElement>("form")!.requestSubmit());
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({
      interval: "annual", custom: expect.objectContaining({ quoteReference: "quote-annual" }),
    }));
    const query = h.get.mock.calls.filter(([path]) => path.endsWith("/quote")).at(-1)![1];
    expect(query.params.interval).toBe("annual");
  });
});

describe("plans for an existing server", () => {
  it("shows the saved paid plan once and offers only larger presets by default", async () => {
    await render(picker("starter", { billingState: { tier: "starter", status: "active", plan: offer("starter"), subscription: subscription("starter") } as BillingState }));
    expect(host.querySelectorAll('section[aria-label="Current plan"]')).toHaveLength(1);
    expect(host.querySelector('section[aria-label="Current plan"]')?.textContent).toContain("Starter");
    expect(host.querySelector('section[aria-label="Current plan"]')?.textContent).toContain("$24");
    expect(planNames()).toEqual(["Pro", "Scale"]);
    expect(sidebarState()).toBe("expanded");
    expect(host.textContent).toContain(copy.plansRoute.upgradeServer);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("keeps lower-cost choices behind Other plans and excludes retired offers", async () => {
    h.get.mockResolvedValueOnce({ data: { ...catalog.data, plans: plans.map(plan => ({ ...plan, availableForPurchase: plan.id !== "hobby" })) } });
    await render(picker("pro"));
    await click(copy.plansRoute.otherPlans);
    expect(planNames()).toContain("Starter");
    expect(planNames()).not.toContain("Hobby");
    expect(host.textContent).toContain(copy.plansRoute.otherPlansHint);
    h.post.mockRejectedValueOnce(new Error("Preview offline"));
    await click(copy.planChange.review);
    expect(h.post).toHaveBeenCalledWith("billing/subscription/change/preview", expect.objectContaining({ workspaceId: "cws-production", planTierId: "starter" }));
    await click(copy.plansRoute.backToUpgrades);
    expect(planNames()).toEqual(["Scale"]);
    expect(sidebarState()).toBe("expanded");
  });

  it("opens Custom from Scale with the saved resources and disables an unchanged purchase", async () => {
    vi.useFakeTimers();
    await render(picker("team", { allocatedDiskGb: 600 }));
    expect(host.querySelector(`form[aria-label="${copy.custom.title}"]`)).not.toBeNull();
    expect(sidebarState()).toBe("expanded");
    expect(input(copy.custom.cpu)?.value).toBe("8");
    expect(input(copy.custom.memory)?.value).toBe("32");
    expect(input(copy.custom.disk)?.value).toBe("600");
    await flushQuote();
    expect(buttons(copy.pricing.currentPlan)[0]?.disabled).toBe(true);
    await edit(input(copy.custom.cpu)!, "9");
    expect(buttons(copy.planChange.review)[0]?.disabled).toBe(true);
    await flushQuote();
    h.post.mockRejectedValueOnce(new Error("Preview offline"));
    await click(copy.planChange.review);
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription/change/preview", expect.objectContaining({
      workspaceId: "cws-production", custom: { resources: { cpuCores: 9, memoryMb: 32768, diskGb: 600 }, quoteReference: "quoted-9-32768-600" },
    }));
    expect(h.post.mock.calls.some(([path]) => path === "billing/subscription")).toBe(false);
  });

  it("resets custom inputs and pending quotes when switching to another server", async () => {
    vi.useFakeTimers();
    await render(picker("team")); await flushQuote();
    await edit(input(copy.custom.cpu)!, "12");
    await render(picker("pro", { workspaceId: "cws-staging" }));
    expect(planNames()).toEqual(["Scale"]);
    await click(copy.custom.name); await flushQuote();
    expect(input(copy.custom.cpu)?.value).toBe("4");
    expect(input(copy.custom.memory)?.value).toBe("16");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("restores an inactive server through its own checkout without offering smaller disks", async () => {
    await render(picker("free", { currentOffer: null, subscription: null, preserveProject: true, allocatedDiskGb: 128 }));
    expect(planNames()).toEqual(["Starter", "Pro", "Scale"]);
    await click("Choose Starter");
    expect(h.post).toHaveBeenCalledWith("billing/subscription", expect.objectContaining({ workspaceId: "cws-production", planTierId: "starter" }));
    expect(h.create).not.toHaveBeenCalled();
  });

  it("keeps pending payment visible and blocks a second plan change", async () => {
    const pendingChange = {
      id: "change-a", direction: "upgrade" as const, status: "payment_pending" as const, currency: "usd" as const,
      current: { name: "Starter", priceCents: 2000 }, next: { name: "Pro", priceCents: 3900 },
      effectiveAt: "2026-10-03T00:00:00Z", amountDueNow: 1250, paymentUrl: "https://checkout.stripe.com/upgrade",
      paymentExpiresAt: null, errorCode: null, cancelable: true, appliedAt: null,
    };
    await render(picker("starter", { subscription: { ...subscription("starter"), pendingChange } }));
    expect(host.textContent).toContain(copy.planChange.paymentPending);
    expect(host.querySelector('a[href="https://checkout.stripe.com/upgrade"]')).not.toBeNull();
    expect(buttons("Choose Pro")[0]?.disabled).toBe(true);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("keeps navigation expanded while loading and uses the remaining plans when the server changes", async () => {
    let ready!: (value: typeof catalog) => void;
    h.get.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    await render(picker("hobby"));
    expect(sidebarState()).toBe("expanded");
    await act(async () => ready(catalog));
    expect(planNames()).toEqual(["Starter", "Pro", "Scale"]);
    expect(sidebarState()).toBe("collapsed");
    await render(picker("pro", { workspaceId: "cws-staging" }));
    expect(planNames()).toEqual(["Scale"]);
    expect(sidebarState()).toBe("expanded");
    expect(h.get).toHaveBeenCalledTimes(1);
  });
});

describe("buying another managed server", () => {
  it("reports the visible choices when an upgrade dialog changes its contents", async () => {
    const onVisiblePlanCountChange = vi.fn();
    await render(picker("starter", { onVisiblePlanCountChange }));
    expect(onVisiblePlanCountChange).toHaveBeenLastCalledWith(2);
    await render(picker("pro", { onVisiblePlanCountChange }));
    expect(onVisiblePlanCountChange).toHaveBeenLastCalledWith(1);
    await render(picker("starter", { onVisiblePlanCountChange }));
    await click(copy.plansRoute.otherPlans);
    expect(onVisiblePlanCountChange).toHaveBeenLastCalledWith(4);
    await click(copy.custom.name);
    expect(onVisiblePlanCountChange).toHaveBeenLastCalledWith(null);
  });

  it("uses normal width for Custom and extra width for the full comparison", async () => {
    await render(<ManagedServerPurchase />);
    expect(sidebarState()).toBe("collapsed");
    await click(copy.custom.name);
    expect(sidebarState()).toBe("expanded");
    await click(copy.custom.presets);
    expect(sidebarState()).toBe("collapsed");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("offers preset and custom plans without an unavailable billing model or credit estimator", async () => {
    await render(<ManagedServerPurchase />);
    expect(planNames()).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(host.querySelector('[role="tabpanel"]')).toBeNull();
    expect(host.textContent).not.toMatch(/PAYG|pay.as.you.go|Prepaid hosting|Credit package/i);
    expect(buttons(copy.custom.name)).toHaveLength(1);
    await click(copy.custom.name);
    expect(host.querySelectorAll('input[type="number"]')).toHaveLength(3);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("supports keyboard switching and resets the purchase choice when the account changes", async () => {
    const page = (scopeKey: string) => <CloudPurchaseProvider management scopeKey={scopeKey} tabs="header">
      <BillingHeader /><CloudPurchaseTabs /><ManagedServerPurchase preserveProject />
    </CloudPurchaseProvider>;
    await render(page("user-a:org-a"));
    const monthly = buttons(copy.purchase.monthly)[0]!;
    monthly.focus();
    await act(async () => monthly.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    const manage = buttons(copy.purchase.manage)[0]!;
    expect(document.activeElement).toBe(manage);
    expect(manage.getAttribute("aria-selected")).toBe("true");
    h.user = "user-b";
    await render(page("user-b:org-a"));
    expect(buttons(copy.purchase.monthly)[0]?.getAttribute("aria-selected")).toBe("true");
    expect(h.post).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("keeps configuration in the page header when billing state resolves without adding a single-item tab", async () => {
    vi.useFakeTimers();
    const page = (ready: boolean) => <CloudPurchaseProvider tabs={ready ? "header" : "none"}>
      <BillingHeader />{ready && <CloudPurchaseTabs />}<ManagedServerPurchase preserveProject />
    </CloudPurchaseProvider>;
    await render(page(false));
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    await click(copy.custom.name); await flushQuote();
    await edit(input(copy.custom.cpu)!, "3"); await flushQuote();
    await render(page(true));
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(input(copy.custom.cpu)?.value).toBe("3");
    expect(host.querySelector("header")?.contains(buttons(copy.custom.name)[0]!)).toBe(true);
    expect([...host.querySelectorAll("h1, h2")].filter(node => node.textContent === copy.onboarding.compareTitle)).toHaveLength(1);
  });

  it("locks purchase navigation while a checkout is being prepared", async () => {
    let finish!: (server: CloudWorkspaceSummary) => void;
    h.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await render(<CloudPurchaseProvider management tabs="header">
      <BillingHeader /><CloudPurchaseTabs /><ManagedServerPurchase preserveProject />
    </CloudPurchaseProvider>);
    await click("Choose Starter");
    const monthly = buttons(copy.purchase.monthly)[0]!;
    const manage = buttons(copy.purchase.manage)[0]!;
    expect(manage.closest('fieldset')?.disabled).toBe(true);
    expect(buttons(copy.custom.name)[0]?.closest('fieldset')?.disabled).toBe(true);
    await act(async () => manage.click());
    expect(monthly.getAttribute("aria-selected")).toBe("true");
    await act(async () => finish(server));
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("opens the shared plans inside a destination dialog and preserves the project when dismissed", async () => {
    await render(<ModalProvider><AddServerFromProject /></ModalProvider>);
    await click("Add a destination");
    const dialog = document.querySelector('[role="dialog"]')!;
    expect([...dialog.querySelectorAll("article h3")].map(heading => heading.textContent)).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    expect(dialog.querySelector("header h2")?.textContent).toBe(copy.workspaces.create);
    expect(dialog.closest('[data-modal-surface="frosted"]')).toBeTruthy();
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Project name"]')?.value).toBe("Keep this project");
  });

  it("keeps the acquisition flow in place while its checkout is being prepared", async () => {
    let finish!: (server: CloudWorkspaceSummary) => void;
    h.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await render(<ModalProvider><AddServerFromProject /></ModalProvider>);
    await click("Add a destination");
    await click("Choose Starter");
    const connect = buttons(baseDictionary.servers.acquire.connected.label)[0]!;
    expect(connect.disabled).toBe(true);
    await act(async () => connect.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Choose Pro");
    await act(async () => finish(server));
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("creates a server with its default name only after a plan is chosen", async () => {
    await render(<ManagedServerPurchase preserveProject />);
    expect(planNames()).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    expect(host.querySelector('input:not([aria-label="Referral code"])')).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledExactlyOnceWith({ name: copy.workspaces.defaultName, idempotencyKey: expect.any(String) });
  });

  it("reuses the manual server identity after a lost response and reopening the modal", async () => {
    h.create.mockRejectedValueOnce(new Error("Creation response lost"));
    await render(<ManagedServerPurchase preserveProject />);
    await click("Choose Hobby");
    expect(h.post).not.toHaveBeenCalled();
    const first = h.create.mock.calls[0];
    await act(async () => root.unmount()); root = createRoot(host);
    await render(<ManagedServerPurchase preserveProject />);
    await click("Choose Hobby");
    expect(h.create.mock.calls[1]).toEqual(first);
    expect(h.post).toHaveBeenCalledOnce();
    await click("Choose Hobby");
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("ignores retired mail offers in cached Compute catalogs", async () => {
    const includedMail = { recipients: 3000, recipientsPerMinute: 60, mailboxes: 3, domains: 1 };
    h.get.mockResolvedValue({ data: { ...catalog.data, plans: plans.map(plan => ({ ...plan, includedMail })) } });
    await render(<ModalProvider><AddServerFromProject /></ModalProvider>);
    await click("Add a destination");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelectorAll("article h3")).toHaveLength(4);
    expect(dialog?.textContent).not.toMatch(/Free email|sends\/mo|mailboxes|recipients\/min/);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("reopens an existing unpaid purchase without creating another Cloud space", async () => {
    await render(<ModalProvider><AddServerFromProject /></ModalProvider>);
    await click("Add a destination"); await click("Choose Hobby");
    expect(h.create).toHaveBeenCalledOnce();
    await click(copy.workspaces.returnToSetup);
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === "billing/checkouts" ? Promise.resolve({ data: { items: [{
      id: "a".repeat(64), checkoutId: "cs_pending", server, kind: "subscription", name: "Saved Hobby",
      amountCents: 1200, currency: "usd", interval: "monthly", state: "open", canResume: true, canCancel: true,
    }] } }) : ordinary(path, options));
    await click("Add a destination"); await click("Choose Hobby");
    expect(h.create).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Saved Hobby");
    expect(h.post).toHaveBeenCalledOnce();
    h.post.mockResolvedValueOnce({ data: { status: "ready", checkoutId: "cs_pending", checkoutUrl: "https://checkout.stripe.com/original" } });
    await click(copy.pendingPayments.resume);
    expect(h.post).toHaveBeenLastCalledWith("billing/checkout/resume", { workspaceId: server.id, id: "a".repeat(64) });
    expect(window.open).toHaveBeenLastCalledWith("https://checkout.stripe.com/original", "_blank", "noopener,noreferrer");
  });

  it("never creates resources when pending payments cannot be checked", async () => {
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === "billing/checkouts" ? Promise.reject(new Error("Payment status unavailable")) : ordinary(path, options));
    await render(<ManagedServerPurchase preserveProject />); await click("Choose Hobby");
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Payment status unavailable");
  });

  it("opens recovery for a submitted payment without attempting another subscription", async () => {
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === "billing/checkouts" ? Promise.resolve({ data: { items: [{
      id: "a".repeat(64), checkoutId: "cs_processing", server: { ...server, planTierId: "hobby" },
      kind: "subscription", name: "Submitted Hobby payment", amountCents: 1200, currency: "usd",
      interval: "monthly", state: "processing", canResume: false, canCancel: false,
    }] } }) : ordinary(path, options));
    await render(<ManagedServerPurchase preserveProject />); await click("Choose Hobby");
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Submitted Hobby payment");
    expect(document.body.textContent).toContain(copy.pendingPayments.states.processing);
  });

  it("starts a new manual space after the previous purchase completed", async () => {
    h.create.mockResolvedValueOnce({ ...server, planTierId: "hobby", state: "running" });
    await render(<ManagedServerPurchase preserveProject />); await click("Choose Hobby");
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.create.mock.calls[1][0].idempotencyKey).not.toBe(h.create.mock.calls[0][0].idempotencyKey);
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("does not create a space after the pending-payment read resolves for a different account", async () => {
    let finish!: (value: unknown) => void;
    const ordinary = h.get.getMockImplementation()!;
    h.get.mockImplementation((path, options) => path === "billing/checkouts" ? new Promise(resolve => { finish = resolve; }) : ordinary(path, options));
    await render(<ManagedServerPurchase preserveProject />); await click("Choose Hobby");
    h.org = "org-b"; await render(<ManagedServerPurchase preserveProject />);
    await act(async () => finish({ data: { items: [] } }));
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it("keeps the landing-page plan using the live offer without creating anything on arrival", async () => {
    await render(<ManagedServerPurchase preserveProject requestedPlanId="starter" />);
    expect(planNames()).toEqual(["Starter"]);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledWith("billing/subscription", expect.objectContaining({ planTierId: "starter", workspaceId: server.id, returnMode: "tab" }));
  });

  it("lets the visitor compare other plans and safely ignores a removed or invalid requested plan", async () => {
    await render(<ManagedServerPurchase requestedPlanId="starter" />);
    await click(copy.plansRoute.otherPlans);
    expect(planNames()).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    await render(<ManagedServerPurchase requestedPlanId="not-a-live-plan" />);
    expect(planNames()).toEqual(["Hobby", "Starter", "Pro", "Scale"]);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("continues the website's selected preset to checkout once, including Strict Mode effect replay", async () => {
    const key = "72e918ec-8d9c-4b81-bf43-7a5790ca239a";
    const page = () => <StrictMode><ManagedServerPurchase requestedPlanId="starter" autoCheckout checkoutIntent={key} /></StrictMode>;
    await render(page());
    expect(h.create).toHaveBeenCalledExactlyOnceWith({ name: copy.workspaces.defaultName, idempotencyKey: key });
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", {
      planTierId: "starter", interval: "monthly", workspaceId: server.id, idempotencyKey: `${key}-starter-monthly`,
    });
    expect(window.location.href).toBe("https://checkout.stripe.com/new-server");
    expect(window.open).not.toHaveBeenCalled();
    await render(page());
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("asks for a new choice when an old pricing link points to a removed draft", async () => {
    const key = "72e918ec-8d9c-4b81-bf43-7a5790ca239a";
    window.location.href = `http://localhost:3000/billing/plans?newServer=1&startCheckout=1&checkoutIntent=${key}`;
    h.create.mockRejectedValueOnce(new ApiError(409, "Purchase removed", { code: "CLOUD_WORKSPACE_PURCHASE_REMOVED" }));
    await render(<ManagedServerPurchase requestedPlanId="starter" autoCheckout checkoutIntent={key} />);
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).not.toHaveBeenCalled();
    const params = new URL(window.location.href).searchParams;
    expect(params.has("startCheckout")).toBe(false);
    const nextKey = params.get("checkoutIntent");
    expect(nextKey).not.toBe(key);
    await click("Choose Starter");
    expect(h.create).toHaveBeenLastCalledWith({ name: copy.workspaces.defaultName, idempotencyKey: nextKey });
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("waits for authentication and the live catalog before continuing a pricing selection", async () => {
    h.sessionPending = true;
    let finish!: (value: unknown) => void;
    h.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const page = () => <ManagedServerPurchase requestedPlanId="starter" autoCheckout />;
    await render(page());
    expect(h.create).not.toHaveBeenCalled();
    await act(async () => finish(catalog));
    expect(h.create).not.toHaveBeenCalled();
    h.sessionPending = false;
    await render(page());
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it.each(["missing-plan", "free", "enterprise"])("does not substitute another checkout for an unavailable pricing selection (%s)", async requestedPlanId => {
    await render(<ManagedServerPurchase requestedPlanId={requestedPlanId} autoCheckout />);
    expect(host.textContent).toContain(copy.plansRoute.requestedPlanUnavailable);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("continues the entry compute plan selected on pricing through the shared checkout", async () => {
    await render(<ManagedServerPurchase requestedPlanId="hobby" autoCheckout />);
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({
      planTierId: "hobby", interval: "monthly", workspaceId: server.id,
    }));
  });

  it("keeps disabled purchases inactive even with an explicit pricing selection", async () => {
    await render(<ManagedServerPurchase requestedPlanId="starter" autoCheckout billingEnabled={false} />);
    expect(host.textContent).toContain(copy.plansRoute.billingUnavailable);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("replays the same server and payment identities after an uncertain response and page reload", async () => {
    h.post.mockRejectedValueOnce(new Error("Lost payment response"));
    const page = () => <ManagedServerPurchase requestedPlanId="starter" autoCheckout />;
    await render(page());
    const key = new URL(window.location.href).searchParams.get("checkoutIntent");
    expect(key).toMatch(/^[a-f0-9-]{36}$/);
    expect(new URL(window.location.href).searchParams.get("organizationId")).toBe("org-a");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Lost payment response");
    const originalCreate = h.create.mock.calls[0];
    const originalCheckout = h.post.mock.calls[0];
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(page());
    expect(h.create.mock.calls[1]).toEqual(originalCreate);
    expect(h.post.mock.calls[1]).toEqual(originalCheckout);
  });

  it("requires a new choice after confirmed cancellation and keeps the server on refresh", async () => {
    const key = "72e918ec-8d9c-4b81-bf43-7a5790ca239a";
    window.location.href = `http://localhost:3000/billing/plans?newServer=1&plan=starter&startCheckout=1&checkoutIntent=${key}`;
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [{
      id: "a".repeat(64), checkoutId: "cs_pending", server, kind: "subscription", name: "Starter", amountCents: 2000,
      currency: "usd", interval: "monthly", state: "open", canResume: true, canCancel: true,
    }] } } : catalog);
    await render(<ManagedServerPurchase requestedPlanId="starter" autoCheckout checkoutIntent={key} />);
    expect(h.post).not.toHaveBeenCalled();
    await click(copy.pendingPayments.cancel);
    h.post.mockResolvedValueOnce({ data: { status: "expired", checkoutId: "cs_pending", checkoutUrl: null } });
    await click(copy.pendingPayments.confirmCancel);
    const url = new URL(window.location.href);
    expect(url.searchParams.has("startCheckout")).toBe(false);
    expect(url.searchParams.get("checkoutIntent")).toBe(key);
    expect(url.searchParams.get("checkoutAttempt")).not.toBe(key);
    expect(h.post).toHaveBeenCalledOnce();
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [] } } : catalog);
    await act(async () => root.unmount()); root = createRoot(host);
    await render(<ManagedServerPurchase requestedPlanId="starter" checkoutIntent={key} />);
    expect(h.post).toHaveBeenCalledOnce();
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledExactlyOnceWith({ name: copy.workspaces.defaultName, idempotencyKey: key });
    expect(h.post.mock.calls[1][1].idempotencyKey).toBe(`${url.searchParams.get("checkoutAttempt")}-starter-monthly`);
    expect(h.post.mock.calls[1][1].workspaceId).toBe(server.id);
  });

  it("starts a fresh explicit purchase after removing the cancelled draft", async () => {
    const key = "72e918ec-8d9c-4b81-bf43-7a5790ca239a";
    window.location.href = `http://localhost:3000/billing/plans?newServer=1&startCheckout=1&checkoutIntent=${key}`;
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [{
      id: "a".repeat(64), checkoutId: "cs_pending", server, kind: "subscription", name: "Starter", amountCents: 2000,
      currency: "usd", interval: "monthly", state: "open", canResume: true, canCancel: true,
    }] } } : catalog);
    await render(<ManagedServerPurchase requestedPlanId="starter" autoCheckout checkoutIntent={key} />);
    await click(copy.pendingPayments.cancel);
    h.post.mockResolvedValueOnce({ data: { status: "expired", checkoutId: "cs_pending", checkoutUrl: null } });
    await click(copy.pendingPayments.confirmCancel);
    h.remove.mockResolvedValueOnce({ data: { accepted: true } });
    await click(copy.pendingPayments.deleteServer);
    await click(copy.workspaces.confirmDelete);
    expect(h.create).not.toHaveBeenCalled();
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [] } } : catalog);
    expect(new URL(window.location.href).searchParams.get("checkoutIntent")).not.toBe(key);
    expect(new URL(window.location.href).searchParams.has("startCheckout")).toBe(false);
    await click("Choose Starter");
    expect(h.create.mock.calls[0][0].idempotencyKey).not.toBe(key);
  });

  it("does not continue a pending pricing purchase in another account or organization", async () => {
    let finish!: (value: CloudWorkspaceSummary) => void;
    h.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const page = () => <ManagedServerPurchase requestedPlanId="starter" autoCheckout />;
    await render(page());
    expect(h.create).toHaveBeenCalledOnce();
    h.org = "org-b";
    await render(page());
    await act(async () => finish(server));
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps checkout and the selected destination through the status handoff (popup blocked: %s)", async (blocked) => {
    if (blocked) vi.mocked(window.open).mockReturnValueOnce(null);
    let billing: BillingState = { tier: "free", status: "credit_exhausted", overQuota: true, subscription: null,
      currentPeriod: { start: null, end: null }, monthlyCreditLimit: 0, buildTimeMinutes: 0,
      balance: { total: 0, quotaLimit: 0, quotaUsed: 0, quotaRemaining: 0 },
      workspace: server, billing: { enabled: true } };
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [] } } : path === "billing/state" ? { data: billing } : catalog);
    const location = window.location.href;
    await render(<ModalProvider><AddServerFromProject /></ModalProvider>);
    await click("Add a destination");
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledExactlyOnceWith("billing/subscription", expect.objectContaining({ workspaceId: server.id }));
    expect(h.readServer).toHaveBeenCalledExactlyOnceWith(server.serverId);
    expect(h.selected).toHaveBeenCalledWith(expect.objectContaining({ id: server.serverId }));
    expect(h.get).toHaveBeenCalledWith("billing/state", { params: { workspaceId: server.id } });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.querySelector('[role="dialog"] article')).toBeNull();
    const link = document.querySelector<HTMLAnchorElement>('a[href="https://checkout.stripe.com/new-server"]');
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noopener noreferrer");
    expect(window.location.href).toBe(location);
    await click(copy.deployGate.checkPlan);
    expect(document.body.textContent).toContain(copy.deployGate.pending);
    billing = { ...billing, tier: "hobby", status: "active", overQuota: false, plan: offer("hobby"), subscription: subscription("hobby") };
    await click(copy.deployGate.checkPlan);
    expect(document.body.textContent).toContain(copy.workspaces.serverPlanReady);
    expect(document.querySelector('a[href="https://checkout.stripe.com/new-server"]')).toBeNull();
    await click(copy.workspaces.returnToSetup);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Project name"]')?.value).toBe("Keep this project");
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("creates one explicit server and reuses it and the checkout attempt after an uncertain response", async () => {
    let created!: (value: CloudWorkspaceSummary) => void;
    h.create.mockReturnValueOnce(new Promise(resolve => { created = resolve; }));
    h.post.mockRejectedValueOnce(new Error("Checkout response lost"));
    const started = vi.fn();
    await render(<BillingWorkspaceProvider workspaceId="cws-already-paid"><ManagedServerPurchase preserveProject onCheckoutStarted={started} /></BillingWorkspaceProvider>);
    await act(async () => { buttons("Choose Starter")[0]!.click(); buttons("Choose Starter")[0]!.click(); });
    expect(h.create).toHaveBeenCalledExactlyOnceWith({ name: copy.workspaces.defaultName, idempotencyKey: expect.any(String) });
    expect(h.post).not.toHaveBeenCalled();
    await act(async () => created(server));
    expect(h.post).toHaveBeenCalledWith("billing/subscription", expect.objectContaining({ workspaceId: server.id, planTierId: "starter" }));
    expect(host.textContent).toContain("Checkout response lost");
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post.mock.calls[1]).toEqual(h.post.mock.calls[0]);
    expect(started).toHaveBeenCalledWith(server, "https://checkout.stripe.com/new-server");
    expect(window.open).toHaveBeenCalledExactlyOnceWith("https://checkout.stripe.com/new-server", "_blank", "noopener,noreferrer");
  });

  it("keeps the new server and exact purchase when retrying from unavailable-capacity feedback", async () => {
    h.post.mockRejectedValueOnce(new ApiError(503, "Unavailable", {
      code: "CLOUD_CAPACITY_UNAVAILABLE", error: "Raw provider failure",
    }));
    await render(<BillingWorkspaceProvider workspaceId="cws-already-paid"><ManagedServerPurchase preserveProject /></BillingWorkspaceProvider>);
    await click("Choose Pro");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(copy.checkoutUnavailable.capacityTitle);
    expect(document.body.textContent).not.toContain("Raw provider failure");
    expect(window.open).not.toHaveBeenCalled();
    expect(h.post.mock.calls[0]![1]).toMatchObject({ workspaceId: server.id, planTierId: "pro" });
    await click(copy.checkoutUnavailable.retry);
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.post.mock.calls[1]).toEqual(h.post.mock.calls[0]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([false, true])("recovers pending payment instead of a raw error and clears canceled purchase identity (delete server: %s)", async remove => {
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [{
      id: "a".repeat(64), checkoutId: "cs_pending", server, kind: "subscription", name: "Saved Starter",
      amountCents: 2000, currency: "usd", interval: "monthly", state: "open", canResume: true, canCancel: true,
    }] } } : catalog);
    h.post.mockImplementation(async path => path === "billing/checkout/cancel"
      ? { data: { status: "expired", checkoutId: "cs_pending", checkoutUrl: null } }
      : { data: { checkoutUrl: "https://checkout.stripe.com/new-server" } });
    h.remove.mockResolvedValue({ ...server, state: "deleting" });
    await render(<ManagedServerPurchase preserveProject />);
    await click("Choose Starter");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(copy.pendingPayments.title);
    expect(document.body.textContent).not.toContain("Raw pending error");
    await click(copy.pendingPayments.cancel); await click(copy.pendingPayments.confirmCancel);
    h.get.mockImplementation(async path => path === "billing/checkouts" ? { data: { items: [] } } : catalog);
    if (remove) {
      await click(copy.pendingPayments.deleteServer); await click(copy.workspaces.confirmDelete);
      h.create.mockResolvedValueOnce({ ...server, id: "cws-replacement", serverId: "server-replacement" });
    }
    await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="${copy.checkoutUnavailable.close}"]`)!.click());
    await click("Choose Starter");
    const attempts = h.post.mock.calls.filter(([path]) => path === "billing/subscription").map(([, input]) => input);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].workspaceId).toBe(remove ? "cws-replacement" : server.id);
    expect(h.create).toHaveBeenCalledTimes(remove ? 1 : 0);
  });

  it("discards an unavailable checkout when the customer changes organization", async () => {
    h.post.mockRejectedValueOnce(new ApiError(503, "Unavailable", { code: "OBLIEN_CHECKOUT_UNAVAILABLE" }));
    await render(<ManagedServerPurchase preserveProject />);
    await click("Choose Starter");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(copy.checkoutUnavailable.checkoutTitle);
    h.org = "org-b";
    await render(<ManagedServerPurchase preserveProject />);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("does not start checkout from an old organization after its server creation completes", async () => {
    let created!: (value: CloudWorkspaceSummary) => void;
    h.create.mockReturnValueOnce(new Promise(resolve => { created = resolve; }));
    const purchase = <ManagedServerPurchase preserveProject />;
    await render(purchase); await click("Choose Starter");
    h.org = "org-b";
    await render(<ManagedServerPurchase preserveProject />);
    await act(async () => created(server));
    expect(h.post).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
    h.create.mockResolvedValueOnce({ ...server, id: "cws-org-b" });
    await click("Choose Starter");
    expect(h.post).toHaveBeenCalledWith("billing/subscription", expect.objectContaining({ workspaceId: "cws-org-b" }));
  });

  it("allows retrying a failed server creation without starting checkout prematurely", async () => {
    h.create.mockRejectedValueOnce(new Error("Server could not be created"));
    await render(<ManagedServerPurchase preserveProject />); await click("Choose Starter");
    expect(buttons("Choose Starter")[0]?.disabled).toBe(false);
    expect(host.textContent).toContain("Server could not be created");
    expect(h.post).not.toHaveBeenCalled();
    await click("Choose Starter");
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("reuses existing Cloud server linking on self-hosted installations", async () => {
    const availableServer = { id: server.serverId, name: "Existing managed server", connection: "cloud", managed: { ...server, state: "running" }, capabilities: {} };
    h.available.mockResolvedValueOnce({ servers: [availableServer] });
    h.connect.mockResolvedValueOnce({ ...server, state: "running" });
    const ready = vi.fn();
    await render(<ManagedServerSetup onReady={ready} />, true);
    expect(host.textContent).toContain("Existing managed server");
    expect(planNames()).toEqual([]);
    await click(baseDictionary.servers.acquire.useServer);
    expect(h.connect).toHaveBeenCalledExactlyOnceWith({ serverId: server.serverId });
    expect(ready).toHaveBeenCalledWith(expect.objectContaining({ id: server.id }), false);
    expect(h.create).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled();
  });
});
