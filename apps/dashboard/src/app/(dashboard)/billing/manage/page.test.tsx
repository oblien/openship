// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { managementPricing, PRICING } from "@repo/core";
import type { ManagementState } from "@repo/contracts";
import ManagePage from "./page";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import { PlatformProvider } from "@/context/PlatformContext";

const h = vi.hoisted(() => ({
  org: "org-one",
  pending: false,
  query: "",
  get: vi.fn(),
  purchase: vi.fn(),
  startTrial: vi.fn(),
  cancelCheckout: vi.fn(),
  confirm: vi.fn(),
  cancel: vi.fn(),
  resumeCheckout: vi.fn(),
  portal: vi.fn(),
  setActive: vi.fn(),
  setOrg: vi.fn(),
  destinations: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("@/lib/api/system", () => ({ systemApi: { listServerDestinations: h.destinations } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: h.replace }),
  useSearchParams: () => new URLSearchParams(h.query),
  usePathname: () => "/billing/manage",
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ isPending: h.pending, data: { user: { id: "owner" }, session: { activeOrganizationId: h.org } } }),
  authClient: { organization: { setActive: h.setActive } },
}));
vi.mock("@/lib/api/client", async (original) => ({
  ...(await original<typeof import("@/lib/api/client")>()),
  setActiveOrganizationId: h.setOrg,
}));
vi.mock("@/context/CloudResourceContext", () => ({ useCloudResourceKey: () => "cloud" }));
vi.mock("@/lib/api/management", () => ({ managementApi: h }));
let root: Root, host: HTMLDivElement;
let state: ManagementState;
const render = () =>
  act(async () =>
    root.render(
      <I18nProvider>
        <PlatformProvider selfHosted={false}>
          <ManagePage />
        </PlatformProvider>
      </I18nProvider>,
    ),
  );
function button(text: string, target: ParentNode = host) {
  const result = [...target.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === text,
  );
  expect(result, text).toBeDefined();
  return result!;
}
const click = (text: string) => act(async () => button(text).click());
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.org = "org-one";
  h.pending = false;
  h.query = "";
  h.setActive.mockResolvedValue({ error: null });
  h.destinations.mockResolvedValue({ servers: [] });
  state = {
    pricing: PRICING.management,
    purchasesAvailable: true,
    cloudIncluded: false,
    active: false,
    serverLimit: 0,
    connectedServers: 0,
    pendingCheckout: false,
    subscription: null,
    change: null,
  };
  h.get.mockImplementation(async () => structuredClone(state));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

it("waits for the current session before switching the purchase organization", async () => {
  h.pending = true;
  h.query = "organizationId=org-one&checkout=success";
  await render();
  expect(h.setActive).not.toHaveBeenCalled();
  expect(h.get).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(host.querySelectorAll("header h1")).toHaveLength(1);
});

it("activates the purchased organization's Manage page before reading billing", async () => {
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  h.query = "organizationId=org-two&checkout=success&plan=priority&tab=payment";
  await render();
  expect(h.get).not.toHaveBeenCalled();
  expect(h.setActive).toHaveBeenCalledWith({ organizationId: "org-two" });
  expect(navigate).toHaveBeenCalledWith(
    "/billing/manage?checkout=success&plan=priority&tab=payment&organizationId=org-two",
  );
});

it("does not show another account's management state when organization activation is forbidden", async () => {
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  h.setActive.mockResolvedValue({ error: { message: "forbidden" } });
  h.query = "organizationId=org-foreign&checkout=success";
  await render();
  expect(h.get).not.toHaveBeenCalled();
  expect(h.setOrg).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(host.querySelector("header h1")?.textContent).toBe(baseDictionary.billing.layout.title);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows one Manage introduction, compares allowances and links to Compute without starting checkout", async () => {
  state.pricing = managementPricing(true);
  h.query = "organizationId=org-one&interval=annual";
  await render();
  const copy = baseDictionary.billing.managementPlans;
  const headings = [...host.querySelectorAll("h1, h2")].map((node) => node.textContent);
  expect(headings.filter((title) => title === "OpenShip Manage")).toHaveLength(1);
  const intro = [...host.querySelectorAll("p")].filter((node) => node.textContent === copy.description);
  expect(intro).toHaveLength(1);
  for (const feature of Object.values(copy.features)) {
    expect(host.textContent).toContain(feature.description);
  }
  const cards = host.querySelectorAll('[role="radiogroup"] label');
  expect(cards).toHaveLength(2);
  expect(cards[0]?.textContent).toContain("3 connected servers");
  expect(cards[1]?.textContent).toContain("5 connected servers");
  for (const card of cards) expect(card.textContent).toContain("$30/year");
  const compute = host.querySelector<HTMLAnchorElement>('a[href^="/billing/plans"]')!;
  expect(compute.textContent).toContain(copy.computeAction);
  const params = new URL(compute.href).searchParams;
  expect(params.get("newServer")).toBe("1");
  expect(params.get("organizationId")).toBe("org-one");
  expect(params.get("interval")).toBe("annual");
  expect(host.querySelector('a[href^="mailto:"]')?.getAttribute("href")).toContain(state.pricing.dedicatedContact);
  expect(h.purchase).not.toHaveBeenCalled();
});

it("carries the annual pricing link into checkout and shows the full charge", async () => {
  state.pricing = managementPricing(true);
  h.query = "plan=priority&interval=annual";
  h.purchase.mockRejectedValueOnce(new Error("Connection lost"));
  await render();
  const interval = host.querySelector('[role="group"][aria-label="Billing interval"]')!;
  expect(interval.querySelector('[aria-pressed="true"]')?.textContent).toContain("Save 17%");
  expect(host.textContent).toContain("$100/year");
  expect(host.textContent).toContain("$30/year per extra server");
  expect(h.purchase).not.toHaveBeenCalled();
  await click("Continue to checkout");
  expect(h.purchase).toHaveBeenCalledWith(expect.objectContaining({
    plan: "priority", servers: 5, interval: "annual",
  }));
  await click("Monthly");
  expect(host.textContent).toContain("$10/mo");
  expect(host.textContent).not.toContain("$100/year");
});

it("does not silently submit monthly when a stale annual pricing link is opened", async () => {
  h.query = "plan=basic&interval=annual";
  await render();
  expect(button("Continue to checkout").disabled).toBe(true);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(h.purchase).not.toHaveBeenCalled();
  await click("Monthly");
  expect(host.textContent).toContain("$5/mo");
  expect(button("Continue to checkout").disabled).toBe(false);
  expect(h.purchase).not.toHaveBeenCalled();
});

it("uses the yearly quote and prorated charge for extra slots on an existing plan", async () => {
  activateManagement();
  state.pricing = managementPricing(true);
  state.subscription = { ...state.subscription!, priceCents: 10000, interval: "annual" };
  h.purchase.mockResolvedValue({
    kind: "quote", quoteId: "annual-slots", interval: "annual",
    priceCents: 13000, monthlyCents: 1083, amountDueNow: 575,
  });
  await render();
  expect(host.textContent).toContain("$100/year");
  await click(baseDictionary.billing.managementDetail.addServer);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => {
    await vi.waitFor(() => expect(h.purchase).toHaveBeenCalledWith(expect.objectContaining({
      plan: "priority", servers: 6, interval: "annual",
    })));
  });
  expect(dialog.textContent).toContain("New yearly total");
  expect(dialog.textContent).toContain("$130");
  expect(dialog.textContent).toContain("$5.75");
  expect(dialog.textContent).not.toContain("$10.83");
});

it("keeps the purchase key after a lost response and waits for quote confirmation", async () => {
  h.purchase.mockRejectedValueOnce(new Error("Connection lost"));
  h.purchase.mockResolvedValueOnce({
    kind: "quote",
    quoteId: "quote-one",
    monthlyCents: 500,
    amountDueNow: 100,
    effectiveAt: new Date().toISOString(),
    url: null,
  });
  await render();
  await click("Continue to checkout");
  expect(host.textContent).toContain("Connection lost");
  await click("Continue to checkout");
  expect(h.purchase.mock.calls[1][0]).toEqual(h.purchase.mock.calls[0][0]);
  expect(host.textContent).toContain("$1 due now");
  expect(h.confirm).not.toHaveBeenCalled();
  let finish!: (value: ManagementState) => void;
  h.confirm.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    button("Confirm change").click();
    button("Confirm change").click();
  });
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(button("Confirm change").disabled).toBe(true);
  await act(async () => finish(state));
  expect(host.textContent).not.toContain("Review your change");
});

it("requires confirmation before cancellation and keeps the paid allowance visible", async () => {
  h.query = "tab=payment";
  state.active = true;
  state.serverLimit = 2;
  state.connectedServers = 1;
  state.subscription = {
    servers: 2,
    baseIncluded: false,
    priceCents: 500,
    periodEnd: new Date(Date.now() + 86400000).toISOString(),
    cancelAtPeriodEnd: false,
    status: "active",
  };
  h.cancel.mockImplementation(async () => {
    state.subscription!.cancelAtPeriodEnd = true;
    return state;
  });
  await render();
  await click("Cancel renewal");
  expect(h.cancel).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Your apps and data keep running");
  await click("Confirm cancellation");
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("1 / 2");
  expect(button("Resume renewal").disabled).toBe(false);
});

function activateManagement(connectedServers = 5) {
  state = {
    ...state,
    active: true,
    connectedServers,
    serverLimit: 5,
    subscription: {
      plan: "priority",
      servers: 5,
      baseIncluded: false,
      priceCents: 1000,
      periodEnd: "2026-12-08T00:00:00Z",
      cancelAtPeriodEnd: false,
      status: "active",
    },
  };
}

it("adds slots without a plan picker and confirms the exact quoted price only once", async () => {
  activateManagement();
  const server = {
    id: "external",
    name: "Production server",
    isLocal: false,
    managed: null,
    sshHost: "192.0.2.10",
    sshUser: "root",
    sshPort: 22,
    projectCount: 3,
  };
  h.destinations.mockResolvedValue({
    servers: [
      server,
      { ...server, id: "cloud", name: "Cloud space", managed: { id: "cloud-plan" } },
      { ...server, id: "local", name: "Local host", isLocal: true },
      { ...server, id: "included", name: "Included Oblien VM", connection: "oblien", sshHost: null },
      { ...server, id: "import", name: "Migration source", purpose: "migration_source" },
    ],
  });
  h.purchase.mockResolvedValue({
    kind: "quote",
    quoteId: "upgrade-seven",
    monthlyCents: 1600,
    amountDueNow: 137,
    effectiveAt: null,
    url: null,
  });
  h.confirm.mockImplementation(async () => {
    state = {
      ...state,
      serverLimit: 7,
      subscription: { ...state.subscription!, servers: 7, priceCents: 1600 },
    };
    return state;
  });
  await render();
  expect(host.querySelector("h1")?.textContent).toBe("OpenShip Manage");
  expect(host.querySelector('a[href="/servers/external"]')?.textContent).toContain(
    "Production server",
  );
  expect(host.textContent).not.toMatch(/Cloud space|Local host|Migration source|Included Oblien VM/);
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(h.get).toHaveBeenCalledOnce();
  expect(h.destinations).toHaveBeenCalledOnce();
  await click(baseDictionary.billing.managementDetail.addServer);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("5 included · $3/month per extra server");
  const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(dialog.querySelector('[role="radiogroup"]')).toBeNull();
  await act(async () => {
    await vi.waitFor(() => expect(h.purchase).toHaveBeenLastCalledWith(expect.objectContaining({ servers: 7 })));
  });
  expect(dialog.textContent).toContain("$1.37");
  expect(h.purchase).toHaveBeenLastCalledWith({
    plan: "priority",
    servers: 7,
    idempotencyKey: expect.any(String),
  });
  expect(h.confirm).not.toHaveBeenCalled();
  await act(async () => {
    const checkout = button(baseDictionary.billing.managementDetail.checkout, dialog);
    checkout.click();
    checkout.click();
  });
  expect(h.confirm).toHaveBeenCalledExactlyOnceWith("upgrade-seven");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain("5 / 7");
  expect(host.querySelector('a[href="/servers/new"]')?.textContent).toContain(
    baseDictionary.billing.managementDetail.addServer,
  );
});

it("keeps an empty paid plan on its detail page and offers the normal server connection form", async () => {
  activateManagement(0);
  await render();
  expect(host.querySelector("h1")?.textContent).toBe("OpenShip Manage");
  expect(host.textContent).toContain(baseDictionary.billing.managementDetail.empty);
  expect(host.textContent).toContain("0 / 5");
  expect(host.querySelector('a[href="/servers/new"]')?.textContent).toContain(
    baseDictionary.billing.managementDetail.addServer,
  );
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(h.purchase).not.toHaveBeenCalled();
});

it("offers the new minimum when changing a saved two-server subscription", async () => {
  activateManagement(2);
  state.serverLimit = 2;
  state.subscription = { ...state.subscription!, servers: 2, priceCents: 2000 };
  await render();
  expect(host.textContent).toContain("2 / 2");
  await click(baseDictionary.billing.workspaces.changePlan);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const count = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(count.min).toBe("5");
  expect(count.value).toBe("5");
  expect(dialog.textContent).toContain("Priority · $20");
  expect(dialog.textContent).toContain("Priority · $10");
  expect(h.purchase).not.toHaveBeenCalled();
});

it("compares a downgrade with the current plan and keeps paid access until its effective date", async () => {
  activateManagement(3);
  h.purchase.mockResolvedValue({
    kind: "quote",
    quoteId: "downgrade-basic",
    monthlyCents: 500,
    amountDueNow: 0,
    effectiveAt: "2026-12-08T00:00:00Z",
    url: null,
  });
  h.confirm.mockImplementation(async () => {
    state = {
      ...state,
      change: { status: "scheduled", effectiveAt: "2026-12-08T00:00:00Z", paymentUrl: null },
    };
    return state;
  });
  await render();
  await click(baseDictionary.billing.workspaces.changePlan);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () =>
    dialog.querySelector<HTMLInputElement>('input[aria-label="Basic"]')!.click(),
  );
  expect(dialog.textContent).toContain("Priority · $10");
  expect(dialog.textContent).toContain("Basic · $5");
  expect(dialog.textContent).toContain("-$5");
  await act(async () => button("Review change", dialog).click());
  expect(h.purchase).toHaveBeenCalledExactlyOnceWith({
    plan: "basic",
    servers: 3,
    idempotencyKey: expect.any(String),
  });
  expect(h.confirm).not.toHaveBeenCalled();
  await act(async () => button("Confirm change", dialog).click());
  expect(h.confirm).toHaveBeenCalledExactlyOnceWith("downgrade-basic");
  expect(host.textContent).toContain("3 / 5");
  expect(host.textContent).toContain("$10");
  expect(host.textContent).toContain("scheduled");
});

it("discards a previous organization's late checkout response", async () => {
  let finish!: (value: unknown) => void;
  h.purchase.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const redirect = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  await render();
  await click("Continue to checkout");
  h.org = "org-two";
  await render();
  await act(async () =>
    finish({ kind: "checkout", url: "https://checkout.stripe.com/old-account" }),
  );
  expect(redirect).not.toHaveBeenCalled();
  expect(button("Continue to checkout").disabled).toBe(false);
});

it.each(["resumeCheckout", "portal"] as const)(
  "does not follow a stale %s link after switching organizations",
  async (method) => {
    h.query = "tab=payment";
    state.pendingCheckout = method === "resumeCheckout";
    state.subscription = {
      servers: 2,
      baseIncluded: false,
      priceCents: 500,
      periodEnd: new Date(Date.now() + 86400000).toISOString(),
      cancelAtPeriodEnd: false,
      status: "active",
    };
    let finish!: (value: unknown) => void;
    h[method].mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const redirect = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    await render();
    await click(method === "resumeCheckout" ? "Resume checkout" : "Payment details & invoices");
    h.org = "org-two";
    state.pendingCheckout = false;
    state.subscription = null;
    await render();
    await act(async () =>
      finish({
        url: "https://checkout.stripe.com/old-account",
        portalUrl: "https://billing.stripe.com/old-account",
      }),
    );
    expect(redirect).not.toHaveBeenCalled();
    expect(button("Continue to checkout").disabled).toBe(false);
  },
);

it("prices four connected servers independently for Basic and Priority", async () => {
  state.connectedServers = 4;
  await render();
  const count = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  const basic = host.querySelector<HTMLInputElement>('input[value="basic"]')!;
  const priority = host.querySelector<HTMLInputElement>('input[value="priority"]')!;
  expect(count.min).toBe("4");
  expect(count.value).toBe("4");
  expect(basic.closest("label")?.textContent).toContain("$8");
  expect(priority.closest("label")?.textContent).toContain("$10");
  await act(async () => priority.click());
  expect(count.min).toBe("5");
  expect(count.value).toBe("5");
  await act(async () => basic.click());
  expect(count.value).toBe("4");
  expect(h.purchase).not.toHaveBeenCalled();
});

it("keeps a manual reservation when comparing plans with different minimums", async () => {
  activateManagement(3);
  state.serverLimit = 7;
  state.subscription = { ...state.subscription!, servers: 7, priceCents: 1600 };
  await render();
  await click(baseDictionary.billing.workspaces.changePlan);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const count = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  const basic = dialog.querySelector<HTMLInputElement>('input[value="basic"]')!;
  const priority = dialog.querySelector<HTMLInputElement>('input[value="priority"]')!;
  await act(async () => basic.click());
  expect(count.value).toBe("7");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(count, "4");
    count.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => priority.click());
  expect(count.value).toBe("5");
  expect(dialog.textContent).toContain("Priority · $10");
  await act(async () => basic.click());
  expect(count.value).toBe("4");
  expect(dialog.textContent).toContain("Basic · $8");
  expect(h.purchase).not.toHaveBeenCalled();
});

it("preserves the website's Priority choice and waits for checkout confirmation", async () => {
  h.query = "plan=priority";
  h.purchase.mockResolvedValue({
    kind: "quote",
    quoteId: "priority",
    monthlyCents: 1000,
    url: null,
  });
  await render();
  expect(host.querySelector<HTMLInputElement>('input[value="priority"]')?.checked).toBe(true);
  expect(h.purchase).not.toHaveBeenCalled();
  await click("Continue to checkout");
  expect(h.purchase).toHaveBeenCalledWith(expect.objectContaining({ plan: "priority", servers: 5 }));
});

it("requires another choice if the requested management plan is no longer offered", async () => {
  h.query = "plan=priority";
  state.pricing = { ...state.pricing, priorityMonthlyCents: undefined };
  await render();
  expect(host.textContent).toContain("The selected plan is no longer available");
  expect(button("Continue to checkout").disabled).toBe(true);
  await click("Continue to checkout");
  expect(h.purchase).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLInputElement>('input[value="basic"]')!.click());
  expect(button("Continue to checkout").disabled).toBe(false);
});

it.each(["processing", "retrying"] as const)("shows the %s deadline and prevents a second purchase", async phase => {
  activateManagement();
  const deadline = "2027-02-10T12:30:00Z";
  state.subscription!.status = phase === "retrying" ? "past_due" : "active";
  state.subscription!.periodEnd = "2027-03-08T12:30:00Z";
  state.subscription!.renewalGrace = { phase, paidThrough: "2027-02-08T12:30:00Z", deadline };
  await render();
  const copy = baseDictionary.billing;
  expect(host.textContent).toContain(copy.serviceRenewal[phase]);
  expect(host.textContent).toContain(new Date(deadline).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }));
  expect(host.textContent).not.toContain(copy.hub.paymentRequired);
  expect(host.textContent).not.toContain(new Date(state.subscription!.periodEnd!).toLocaleDateString());
  expect(button(copy.workspaces.changePlan).disabled).toBe(true);
  if (phase === "retrying") {
    await click(copy.hub.reviewPayment);
    expect(h.replace).toHaveBeenCalledWith("/billing/manage?tab=payment", { scroll: false });
  } else {
    expect(host.textContent).not.toContain(copy.hub.reviewPayment);
  }
  expect(h.purchase).not.toHaveBeenCalled();
});

it("keeps the Manage payment controls in its own payments tab", async () => {
  activateManagement();
  await render();
  expect(host.textContent).not.toContain("Payment details & invoices");
  h.query = "tab=payment";
  await render();
  expect(host.textContent).toContain("Payment details & invoices");
  expect(host.textContent).not.toContain(baseDictionary.billing.managementDetail.empty);
});
it("shows an unfinished Manage purchase as a named pending plan with recovery actions", async () => {
  state.pendingCheckout = true;
  await render();
  expect(host.querySelector("h1")?.textContent).toBe("OpenShip Manage");
  expect(host.textContent).toContain(baseDictionary.billing.hub.paymentRequired);
  expect(button("Resume checkout")).toBeDefined();
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
});

const trialCopy = baseDictionary.billing.managementPlans;
const trialButtons = () =>
  [...host.querySelectorAll("button")].filter((node) => node.textContent?.trim() === trialCopy.startTrial);
const beginTrial = async () => {
  state = {
    ...state, active: true, serverLimit: 3, pendingCheckout: false,
    trial: { status: "active", endsAt: new Date(Date.now() + 86_400_000 * 30).toISOString() },
  };
  return structuredClone(state);
};

it.each(["plan=basic", "plan=basic&interval=annual"])("starts the free trial from the pricing link ?%s without checkout", async (query) => {
  state.pricing = managementPricing(true);
  state.trial = { status: "eligible" };
  h.query = query;
  h.startTrial.mockImplementation(beginTrial);
  await render();
  expect(h.startTrial).not.toHaveBeenCalled();
  expect(trialButtons()).toHaveLength(1);
  expect(host.textContent).not.toContain("Continue to checkout");
  await click(trialCopy.startTrial);
  expect(h.startTrial).toHaveBeenCalledOnce();
  expect(h.purchase).not.toHaveBeenCalled();
  expect(h.cancelCheckout).not.toHaveBeenCalled();
  expect(host.querySelector('a[href="/servers/new"]')).not.toBeNull();
});

it("closes an abandoned checkout before starting the trial", async () => {
  state.trial = { status: "eligible" };
  state.pendingCheckout = true;
  h.query = "plan=basic";
  h.cancelCheckout.mockImplementation(async () => {
    expect(h.startTrial).not.toHaveBeenCalled();
    state = { ...state, pendingCheckout: false };
    return structuredClone(state);
  });
  h.startTrial.mockImplementation(beginTrial);
  await render();
  expect(host.textContent).not.toContain(baseDictionary.billing.hub.paymentRequired);
  expect(trialButtons()).toHaveLength(1);
  await click(trialCopy.startTrial);
  expect(h.cancelCheckout).toHaveBeenCalledOnce();
  expect(h.startTrial).toHaveBeenCalledOnce();
  expect(h.resumeCheckout).not.toHaveBeenCalled();
});

it("keeps a checkout that was paid while the trial was on screen", async () => {
  state.trial = { status: "eligible" };
  state.pendingCheckout = true;
  h.query = "plan=basic";
  h.cancelCheckout.mockImplementation(async () => {
    state = { ...state, trial: undefined };
    return structuredClone(state);
  });
  await render();
  await click(trialCopy.startTrial);
  expect(h.startTrial).not.toHaveBeenCalled();
  expect(trialButtons()).toHaveLength(0);
});

it("does not offer the trial on return from a completed checkout", async () => {
  state.trial = { status: "eligible" };
  state.pendingCheckout = true;
  h.query = "organizationId=org-one&checkout=success";
  await render();
  expect(trialButtons()).toHaveLength(0);
  expect(host.textContent).not.toContain(trialCopy.trialOffer);
});
