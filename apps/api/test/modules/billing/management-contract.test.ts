import type { ManagementPlanId } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  managementOffer,
  managementAccess,
  paidManagement,
  managementCloudBenefitOffer,
} from "@repo/platform/engine/modules/billing/management-contract";
import { subscriptionPlan } from "@repo/platform/engine/modules/billing/billing-catalog";
import {
  OblienBillingApi,
  type OblienEntitlement,
  type OblienSubscription,
} from "@repo/platform/engine/lib/oblien-billing-api";
import { savedOffer, savedMetadata } from "../../helpers/saved-cloud-offer";

function cycle(servers = 3, cloud = false, plan: ManagementPlanId = "basic", interval: "monthly" | "annual" = "monthly") {
  const terms = managementOffer("org_test", "os-manage-test", servers, cloud, plan, interval);
  const start = new Date(Date.now() - 86400000).toISOString();
  const end = new Date(Date.now() + 86400000).toISOString();
  const subscription: NonNullable<OblienSubscription> = {
    ...terms,
    tierId: "reseller",
    billingInterval: interval === "annual" ? "yearly" : "monthly",
    status: "active",
    periodStart: start,
    periodEnd: end,
    cancelAtPeriodEnd: false,
    canceledAt: null,
  };
  const entitlement: OblienEntitlement = {
    success: true,
    namespace: "os-manage-test",
    tierId: "reseller",
    status: "active",
    billingMode: "service",
    computeCovered: false,
    serviceCovered: true,
    servicePaidThrough: end,
    periodStart: start,
    periodEnd: end,
    quota: { limit: 0, used: 0, balance: 0, overdraft: 0, suspendThreshold: 0 },
  };
  return { subscription, entitlement, end };
}
const paid = (c: ReturnType<typeof cycle>) =>
  paidManagement("org_test", "os-manage-test", c.subscription, c.entitlement);

describe("Manage service renewal coverage", () => {
  async function renewal(advanced = true) {
    const c = cycle();
    const paidThrough = advanced ? c.subscription.periodStart! : c.end;
    const deadline = new Date(Date.parse(paidThrough) + 37 * 3600_000).toISOString();
    const provider = new OblienBillingApi({
      clientId: "test-id", clientSecret: "test-secret",
      fetch: (async url => {
        const request = new URL(String(url));
        expect(request.pathname).toBe("/v2/billing/entitlement");
        expect(request.searchParams.get("namespace")).toBe(c.entitlement.namespace);
        return Response.json({
          ...c.entitlement, servicePaidThrough: paidThrough,
          renewalGrace: {
            version: 1, namespace: c.entitlement.namespace, eligible: true, state: "grace",
            phase: "processing", startsAt: paidThrough, deadline,
          },
        });
      }) as typeof fetch,
    });
    c.entitlement = await provider.getEntitlement(c.entitlement.namespace);
    const at = (time: number) => paidManagement("org_test", c.entitlement.namespace, c.subscription, c.entitlement, time);
    return { ...c, at, deadline, paidThrough };
  }

  it.each([true, false])("uses the provider cutoff with invoice period advanced = %s", async advanced => {
    const { at, deadline, paidThrough } = await renewal(advanced);
    const start = Date.parse(paidThrough);
    expect(at(start - 1)).toMatchObject({ periodEnd: paidThrough, renewalGrace: undefined });
    expect(at(start)).toMatchObject({
      periodEnd: deadline, renewalGrace: { phase: "processing", paidThrough, deadline },
    });
    expect(at(Date.parse(deadline) - 1)).toBeTruthy();
    expect(at(Date.parse(deadline))).toBeNull();
  });

  it("requires current, eligible, same-namespace coverage even when the next period looks paid", async () => {
    const { entitlement, subscription, at, paidThrough } = await renewal();
    const start = Date.parse(paidThrough);
    const grace = entitlement.renewalGrace!;
    for (const invalid of [
      { namespace: "another-namespace" }, { eligible: false }, { state: "expired" },
      { phase: null }, { startsAt: subscription.periodEnd }, { deadline: null },
    ] as const) {
      entitlement.renewalGrace = { ...grace, ...invalid };
      expect(at(start)).toBeNull();
    }
    entitlement.renewalGrace = undefined;
    expect(at(start)).toBeNull();
    entitlement.renewalGrace = grace;
    subscription.cancelAtPeriodEnd = true;
    expect(at(start)).toBeNull();
    expect(at(start - 1)).toMatchObject({ periodEnd: paidThrough });
    subscription.cancelAtPeriodEnd = false;
    subscription.canceledAt = paidThrough;
    expect(at(start)).toBeNull();
    subscription.canceledAt = null;
    entitlement.serviceCovered = false;
    expect(at(start)).toBeNull();
    entitlement.serviceCovered = true;
    entitlement.servicePaidThrough = null;
    expect(at(start)).toBeNull();
    entitlement.servicePaidThrough = undefined;
    expect(at(start)).toBeNull();
  });
});

describe("Manage paid contracts", () => {
  it("binds each annual price, server allowance and Cloud discount to the paid interval", () => {
    const basic = cycle(3, false, "basic", "annual");
    expect(paid(basic)).toMatchObject({ plan: "basic", priceCents: 5000, interval: "annual" });
    expect(managementCloudBenefitOffer("org_test", "os-manage-test", basic.subscription)).toBeNull();
    expect(paid(cycle(5, false, "priority", "annual"))).toMatchObject({ priceCents: 10000 });
    const extra = cycle(6, false, "priority", "annual");
    expect(extra.subscription.offer).toMatchObject({ unitAmount: 13000, credits: 0, billingMode: "service" });
    const discounted = managementCloudBenefitOffer("org_test", "os-manage-test", extra.subscription);
    expect(discounted?.offer).toEqual(cycle(6, true, "priority", "annual").subscription.offer);
    expect(discounted?.offer.unitAmount).toBe(8000);
    expect(paid(cycle(4, true, "basic", "annual"))).toMatchObject({ priceCents: 3000 });
    expect(() => cycle(3, true, "basic", "annual")).toThrow(/already includes/);
    basic.subscription.billingInterval = "monthly";
    expect(() => paid(basic)).toThrow(/organization/);
    const monthly = cycle();
    monthly.subscription.billingInterval = "yearly";
    expect(() => paid(monthly)).toThrow(/organization/);
    extra.subscription.offer!.unitAmount = 1300;
    expect(() => paid(extra)).toThrow(/organization/);
  });

  it("prices the organization allowance and waives only the Cloud base, without granting compute", () => {
    expect(managementOffer("org", "ns", 3, false).offer).toMatchObject({
      unitAmount: 500,
      billingMode: "service",
      credits: 0,
    });
    expect(managementOffer("org", "ns", 5, false).offer.unitAmount).toBe(1100);
    expect(managementOffer("org", "ns", 5, true).offer.unitAmount).toBe(600);
    expect(() => managementOffer("org", "ns", 3, true)).toThrow(/already includes/);
    expect(() => managementOffer("org", "ns", 2, false)).toThrow();
  });
  it("keeps priority support paid and separate from included Basic management", () => {
    const priority = cycle(5, false, "priority");
    expect(priority.subscription.offer).toMatchObject({ unitAmount: 1000, billingMode: "service", credits: 0 });
    expect(paid(priority)).toMatchObject({ plan: "priority", servers: 5 });
    const included = managementCloudBenefitOffer("org_test", "os-manage-test", priority.subscription)!;
    expect(included.offer.unitAmount).toBe(500);
    expect(JSON.parse(included.metadata.openship_management)).toMatchObject({ plan: "priority", includedServers: 5, baseIncluded: true, basePriceCents: 0, supportMonthlyCents: 500 });
    const current = { verified: paid(priority), cloudCoveredUntil: null, trialEndsAt: null };
    expect(managementAccess(current)).toMatchObject({ serverLimit: 5, support: "priority" });
    expect(managementAccess(current, Date.parse(priority.end))).toMatchObject({ serverLimit: 0, support: null });
    expect(() => managementOffer("org", "ns", 4, false, "priority")).toThrow();
    expect(managementOffer("org", "ns", 6, false, "priority").offer.unitAmount).toBe(1300);
    expect(managementOffer("org", "ns", 5, true, "priority").offer.unitAmount).toBe(500);
    expect(managementOffer("org", "ns", 6, true, "priority").offer.unitAmount).toBe(800);
    expect(paid({ ...priority, entitlement: { ...priority.entitlement, serviceCovered: false } })).toBeNull();
    const basic = cycle();
    const metadata = JSON.parse(basic.subscription.metadata!.openship_management!);
    basic.subscription.metadata!.openship_management = JSON.stringify({ ...metadata, plan: "priority", supportMonthlyCents: 500 });
    expect(() => paid(basic)).toThrow(/organization/);
  });
  it("continues verifying saved v1 Basic terms without rewriting the paid price", () => {
    const c = cycle();
    c.subscription.metadata!.openship_management = '{"version":1,"servers":2,"includedServers":2,"baseIncluded":false,"basePriceCents":500,"extraServerMonthlyCents":300}';
    c.subscription.offer!.reference = "openship:manage:v1:659c661c1cab2ac9661c491b";
    c.subscription.offer!.unitAmount = 500;
    const before = structuredClone(c.subscription);
    expect(paid(c)).toMatchObject({ plan: "basic", servers: 2, priceCents: 500 });
    expect(c.subscription).toEqual(before);
  });
  it("keeps saved two-server Priority subscriptions on their original terms", () => {
    const c = cycle();
    c.subscription.metadata!.openship_management = JSON.stringify({
      version: 2, servers: 2, includedServers: 2, baseIncluded: false, basePriceCents: 500,
      extraServerMonthlyCents: 300, plan: "priority", supportMonthlyCents: 1500,
    });
    c.subscription.offer!.reference = "openship:manage:v2:c0b07187d471ac8fbcfbe762";
    c.subscription.offer!.unitAmount = 2000;
    expect(paid(c)).toMatchObject({ plan: "priority", servers: 2, priceCents: 2000 });
    expect(managementCloudBenefitOffer("org_test", "os-manage-test", c.subscription)?.offer.unitAmount).toBe(1500);
  });
  it("requires paid proof for this organization, namespace and exact cycle", () => {
    const c = cycle();
    expect(paid(c)?.servers).toBe(3);
    for (const patch of [
      { namespace: "other" },
      { periodEnd: new Date(Date.now() + 172800000).toISOString() },
      { computeCovered: true },
      { billingMode: "monthly" as const },
    ]) {
      expect(() => paid({ ...c, entitlement: { ...c.entitlement, ...patch } })).toThrow(/verified/);
    }
    expect(() =>
      paidManagement("foreign_org", "os-manage-test", c.subscription, c.entitlement),
    ).toThrow(/organization/);
    expect(paid({ ...c, entitlement: { ...c.entitlement, serviceCovered: false } })).toBeNull();
    expect(
      paidManagement(
        "org_test",
        "os-manage-test",
        c.subscription,
        c.entitlement,
        Date.parse(c.end) + 1,
      ),
    ).toBeNull();
  });
  it("honors the paid allowance through cancellation and loss of Cloud coverage", () => {
    const c = cycle(4, true);
    c.subscription.cancelAtPeriodEnd = true;
    const verified = paid(c)!;
    const current = { verified, cloudCoveredUntil: null, trialEndsAt: null };
    expect(managementAccess(current).serverLimit).toBe(4);
    expect(managementAccess(current, Date.parse(c.end) + 1).serverLimit).toBe(0);
    expect(managementAccess({ verified: null, cloudCoveredUntil: new Date(c.end), trialEndsAt: null }).serverLimit).toBe(3);
  });
  it("ends Basic access exactly at the trial deadline without a Cloud discount", () => {
    const trialEndsAt = new Date("2027-02-28T12:34:56.000Z");
    const current = { verified: null, cloudCoveredUntil: null, trialEndsAt };
    expect(managementAccess(current, trialEndsAt.getTime() - 1)).toMatchObject({
      active: true, serverLimit: 3, support: "email", cloudIncluded: false, trial: { status: "active" },
    });
    expect(managementAccess(current, trialEndsAt.getTime())).toMatchObject({
      active: false, serverLimit: 0, support: null, cloudIncluded: false, trial: { status: "expired" },
    });
  });
  it("rejects modified prices or terms and discounts existing extra servers at renewal", () => {
    const c = cycle(4);
    expect(
      managementCloudBenefitOffer("org_test", "os-manage-test", c.subscription)?.offer.unitAmount,
    ).toBe(300);
    c.subscription.offer!.unitAmount = 1;
    expect(() => paid(c)).toThrow(/organization/);
  });
  it("still reads the saved Hobby compute contract after new Hobby sales close", () => {
    const sub = {
      tierId: "reseller",
      status: "active",
      billingInterval: "monthly",
      periodStart: null,
      periodEnd: null,
      cancelAtPeriodEnd: false,
      offer: savedOffer("hobby"),
      metadata: savedMetadata("hobby", "org_test", "ns_test"),
    } as NonNullable<OblienSubscription>;
    expect(subscriptionPlan(sub, "org_test", "ns_test").tier).toBe("hobby");
  });
});
