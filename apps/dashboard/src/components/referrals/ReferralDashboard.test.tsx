// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReferralDashboard } from "./ReferralDashboard";
import { payoutCents } from "./referral-presentation";
import { baseDictionary } from "@/i18n";
import { ApiError } from "@/lib/api/client";
import type { ReferralOverview } from "@repo/contracts";

const h = vi.hoisted(() => ({ request: vi.fn(), user: "alice" }));
vi.mock("@/lib/api/referral-program", () => ({ referralRequest: h.request }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: h.user }, session: { activeOrganizationId: "team" } } }),
}));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary, locale: "en" }),
}));
vi.mock("@/components/billing/useCloudBilling", () => ({
  useCloudPlans: () => ({ payload: { plans: [], annual: { enabled: true } } }),
}));
let root: Root, host: HTMLDivElement;
const state = () => ({
  available: true,
  program: { version: 1 as const, policies: [] },
  member: {
    enabled: true,
    payoutMinimumCents: 5000,
    payoutDestination: {
      revision: "10000000-0000-4000-8000-000000000001",
      method: "paypal" as const,
      accountName: "Example Partner",
      label: "p•••@example.com",
    },
  },
  summary: {
    currency: "usd" as const,
    available: 6500,
    earned: 10000,
    reversed: 500,
    credited: 9500,
    reserved: 2000,
    paid: 1000,
    referrals: 2,
    converted: 2,
  },
});
const button = (label: string) =>
  [...document.querySelectorAll("button")].reverse().find((b) => b.textContent?.trim() === label)!;
const render = () =>
  act(async () => {
    root.render(<ReferralDashboard key={h.user} />);
  });
async function amount(value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.user = "alice";
  h.request.mockReset();
  h.request.mockImplementation(async (name) =>
    name === "overview" ? state() : { total: 0, items: [] },
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("recovers the links tab after a gateway failure without showing a false empty list", async () => {
  h.request
    .mockImplementationOnce(async () => state())
    .mockRejectedValueOnce(new ApiError(502, "", { detail: "Gateway diagnostics" }));
  await render();
  expect(host.textContent).toContain(baseDictionary.referrals.loadFailed);
  expect(host.textContent).not.toContain("Gateway diagnostics");
  expect(host.textContent).not.toContain(baseDictionary.referrals.emptyLinksTitle);
  await act(async () => button("Try again").click());
  expect(host.textContent).toContain(baseDictionary.referrals.emptyLinksTitle);
});

const revoked = {
  id: "18f9eda9-6310-4440-a115-7907da5c485b",
  name: "Launch",
  code: "AF-0123456789",
  url: "https://app.example.test/r/AF-0123456789",
  commissionBps: 2000,
  discountBps: 500,
  durationMonths: 12,
  status: "revoked",
  canDelete: true,
};

it.each(["expired", "disabled"])("requires revocation before deletion when %s", async (status) => {
  let link = { ...revoked, status, canDelete: false };
  h.request.mockImplementation(async (name) => {
    if (name === "overview") return state();
    if (name === "revokeOffer") {
      link = revoked;
      return link;
    }
    return { total: 1, items: [link] };
  });
  await render();
  expect(button("Delete")).toBeUndefined();
  await act(async () => button("Revoke").click());
  await act(async () => button("Revoke link").click());
  expect(h.request).toHaveBeenCalledWith("revokeOffer", { id: revoked.id });
  expect(button("Delete")).toBeDefined();
  expect(button("Revoke")).toBeUndefined();
  expect(h.request).not.toHaveBeenCalledWith("deleteOffer", expect.anything());
});

it("requires a revoked status and provider support, then confirms deletion of the chosen link", async () => {
  const links = [
    { ...revoked, id: "old", name: "Older provider", canDelete: undefined },
    { ...revoked, id: "live", name: "Live", status: "active" },
    revoked,
  ];
  h.request.mockImplementation(async (name) => {
    if (name === "overview") return state();
    if (name === "deleteOffer") {
      links.pop();
      return { id: revoked.id, deleted: true };
    }
    return { total: links.length, items: [...links] };
  });
  await render();
  expect(
    [...host.querySelectorAll("article")].filter((el) => el.textContent?.includes("Delete")),
  ).toHaveLength(1);
  expect(button("Revoke")).toBeDefined();
  await act(async () => button("Delete").click());
  expect(host.textContent).toContain(baseDictionary.referrals.deleteLinkHint);
  await act(async () => button("Cancel").click());
  expect(h.request).not.toHaveBeenCalledWith("deleteOffer", expect.anything());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete link").click());
  expect(h.request).toHaveBeenCalledWith("deleteOffer", { id: revoked.id });
  expect(host.textContent).not.toContain("Launch");
  expect(host.textContent).toContain("Older provider");
  expect(host.textContent).toContain("Live");
});

it("keeps failed deletions visible and returns to the previous page after a successful retry", async () => {
  let attempts = 0;
  h.request.mockImplementation(async (name, input) => {
    if (name === "overview") return state();
    if (name === "deleteOffer") {
      if (++attempts === 1) throw new Error("Please retry");
      return { id: revoked.id, deleted: true };
    }
    return {
      total: attempts === 2 ? 10 : 11,
      items: input.offset ? [revoked] : [{ ...revoked, id: "first", name: "First page" }],
    };
  });
  await render();
  await act(async () => button(baseDictionary.referrals.next).click());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete link").click());
  expect(host.textContent).toContain("Launch");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => button("Delete link").click());
  expect(host.textContent).toContain("First page");
  expect(host.textContent).not.toContain("Launch");
});

it("opens the payout form on demand and preserves an uncertain request across reopening", async () => {
  await render();
  expect(host.textContent).toContain("$65.00");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('input[inputmode="decimal"]')).toBeNull();
  await act(async () => button("Request payout").click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("$50.00");
  expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe(
    "65.00",
  );
  await amount("49.99");
  expect(button("Request payout").disabled).toBe(true);
  await amount("65.01");
  expect(button("Request payout").disabled).toBe(true);
  await amount("50");
  expect(button("Request payout").disabled).toBe(false);
  h.request.mockImplementation(async (name) => {
    if (name === "requestPayout") throw new Error("Connection interrupted");
    return name === "overview" ? state() : { total: 0, items: [] };
  });
  await act(async () => button("Request payout").click());
  await act(async () =>
    document.querySelector<HTMLButtonElement>("[data-modal-surface] > button")!.click(),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => button("Request payout").click());
  await act(async () => button("Request payout").click());
  const calls = h.request.mock.calls.filter(([name]) => name === "requestPayout");
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toEqual(calls[1][1]);
  expect(calls[0][1].amountCents).toBe(5000);
});
it.each([
  { balance: 4999, enabled: true },
  { balance: 6500, enabled: false },
  { balance: 0, enabled: true },
])(
  "keeps history and cancellation available without offering an ineligible payout: %j",
  async ({ balance, enabled }) => {
    const overview = state();
    overview.summary.available = balance;
    overview.member.enabled = enabled;
    h.request.mockImplementation(async (name) =>
      name === "overview"
        ? overview
        : name === "payouts"
          ? {
              total: 1,
              items: [
                {
                  id: "pending-payout",
                  amountCents: 5000,
                  status: "pending",
                  createdAt: "2026-10-25T00:00:00Z",
                },
              ],
            }
          : { total: 0, items: [] },
    );
    await render();
    expect(button("Request payout")).toBeUndefined();
    expect(document.querySelector('input[inputmode="decimal"]')).toBeNull();
    await act(async () => button("Payouts").click());
    expect(host.textContent).toContain("$50.00");
    await act(async () => button("Cancel request").click());
    expect(h.request).toHaveBeenCalledWith("cancelPayout", { id: "pending-payout" });
  },
);
it("closes a successful request, opens its history, and hides the action when the balance is reserved", async () => {
  let overview = state();
  overview.summary.available = 5000;
  h.request.mockImplementation(async (name) => {
    if (name === "requestPayout") {
      overview = { ...overview, summary: { ...overview.summary, available: 0, reserved: 7000 } };
      return { id: "new-payout" };
    }
    return name === "overview" ? overview : { total: 0, items: [] };
  });
  await render();
  await act(async () => button("Request payout").click());
  await act(async () => button("Request payout").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(button("Request payout")).toBeUndefined();
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Payouts");
});
it("keeps private results and drafts out of a different account", async () => {
  let resolve!: (value: unknown) => void;
  h.request.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  await render();
  h.user = "bob";
  h.request.mockResolvedValue({ ...state(), available: false });
  await render();
  await act(async () => resolve(state()));
  expect(host.textContent).toContain("not available yet");
  expect(host.textContent).not.toContain("$65.00");
});
it("shows an unavailable state instead of fabricated earnings when the provider fails", async () => {
  h.request.mockRejectedValue(new Error("Provider unavailable"));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Provider unavailable");
  expect(host.textContent).not.toContain("$0.00");
  expect(button("Try again")).toBeDefined();
});
it("handles money as decimal cents and rejects exponent, fractional-cent and unsafe inputs", () => {
  expect(payoutCents("50.01")).toBe(5001);
  expect(payoutCents("50")).toBe(5000);
  for (const input of ["5e3", "50.001", "-1", "Infinity", "999999999999999999", "", "0.99"])
    expect(payoutCents(input)).toBeNull();
});

it("offers illustrated first-link and customer guidance without inventing records", async () => {
  const overview: ReferralOverview = state();
  overview.program.policies = [
    {
      id: "program",
      name: "Cloud",
      commissionBps: 2000,
      durationMonths: 12,
      minimumMonthlyCents: 1000,
      payoutMinimumCents: 5000,
      planId: null,
    },
  ];
  h.request.mockImplementation(async (name) =>
    name === "overview" ? overview : { total: 0, items: [] },
  );
  await render();
  expect(host.textContent).toContain("Your next referral starts here");
  await act(async () => button("Create link").click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Choose a discount");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  await act(async () => button("Referred customers2").click());
  expect(host.textContent).toContain("Your referrals, all in one place");
  await act(async () => button("View your links").click());
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Links");
});

it("shows each program's own terms and the member's individual payout minimum", async () => {
  const overview: ReferralOverview = state();
  overview.member!.payoutMinimumCents = 7500;
  overview.program.policies = [
    {
      id: "short",
      name: "Short program",
      commissionBps: 2000,
      durationMonths: 6,
      minimumMonthlyCents: 1000,
      payoutMinimumCents: 5000,
      planId: null,
    },
    {
      id: "long",
      name: "Long program",
      commissionBps: 1000,
      durationMonths: 24,
      minimumMonthlyCents: 1000,
      payoutMinimumCents: 5000,
      planId: null,
    },
  ];
  h.request.mockImplementation(async (name) =>
    name === "overview" ? overview : { total: 0, items: [] },
  );
  await render();
  const program = host.querySelector("aside section")!;
  const terms = [...program.querySelectorAll("h3")].map((el) => el.parentElement!.textContent);
  expect(terms[0]).toContain("20%");
  expect(terms[0]).toContain("6 months");
  expect(terms[1]).toContain("10%");
  expect(terms[1]).toContain("24 months");
  expect(program.textContent).toContain("$75.00");
  expect(button("Request payout")).toBeUndefined();
});

it("keeps earned funds requestable when there are no programs for new links", async () => {
  await render();
  expect(button("Create link")).toBeUndefined();
  expect(button("Request payout")).toBeDefined();
});

it("keeps enrollment distinct from an empty member account", async () => {
  h.request.mockResolvedValue({ ...state(), member: null });
  await render();
  expect(host.textContent).toContain("Share OpenShip. Earn on renewals.");
  expect(host.textContent).not.toContain("$65.00");
  expect(button("Join the program").disabled).toBe(true);
});
