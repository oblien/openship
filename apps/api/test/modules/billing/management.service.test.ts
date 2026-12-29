import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import type {
  OblienCheckout,
  OblienSubscription,
} from "@repo/platform/engine/lib/oblien-billing-api";

const h = vi.hoisted(() => ({
  cloud: true,
  target: "cloud-saas",
  nodeEnv: "test",
  enabled: true,
  supported: true,
  covered: false,
  rejectCoverage: false,
  paid: true,
  subscriptions: new Map<string, NonNullable<OblienSubscription>>(),
  checkouts: new Map<
    string,
    { request: OblienCheckout; id: string; expired: boolean; fulfilled: boolean }
  >(),
  lostResponse: false,
  prepare: vi.fn(),
  provider: {
    createCheckout: vi.fn(),
    getCheckout: vi.fn(),
    cancelCheckout: vi.fn(),
    getCatalog: vi.fn(),
    getCapacityCatalog: vi.fn(),
    getSubscription: vi.fn(),
    getEntitlement: vi.fn(),
    previewPlanChange: vi.fn(),
    changePlan: vi.fn(),
    cancelSubscription: vi.fn(),
    resumeSubscription: vi.fn(),
  },
}));
vi.mock("@repo/platform/engine/config/env", async (original) => {
  const actual = await original<typeof import("@repo/platform/engine/config/env")>();
  return {
    ...actual,
    get runtimeTargetId() { return h.target; },
    env: {
      ...actual.env,
      get NODE_ENV() { return h.nodeEnv; },
      get CLOUD_MODE() {
        return h.cloud;
      },
      get BILLING_ENABLED() {
        return h.enabled;
      },
    },
  };
});
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienBillingApi: () => h.provider,
}));
vi.mock("@repo/platform/engine/lib/oblien-namespace", () => ({ ensureCloudNamespace: h.prepare }));
import { db, eq, repos, schema } from "@repo/db";
import { generateId } from "@repo/core";
import { subscriptionMetadata, subscriptionOffer } from "@repo/platform/engine/modules/billing/billing-catalog";
import { managementOffer } from "@repo/platform/engine/modules/billing/management-contract";
import type { ManagementPlanId } from "@repo/contracts";
import { OperationError } from "@repo/contracts";
import { Hono } from "hono";
import { OpenshipClient } from "@repo/sdk/client";
import { createShip } from "@repo/sdk/native";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { managementBillingRoutes } from "../../../src/modules/billing/management-billing.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { seedOwner } from "../jobs/_harness";
import { assertManagementActive } from "@repo/platform/engine/modules/billing/management.service";
import {
  getManagement,
  managementTrialEnd,
  startManagementTrial,
  purchaseManagement,
  cancelManagementCheckout,
  cancelManagementSubscription,
  resumeManagementSubscription,
  assertManagementAccess,
  syncManagementBilling,
  managementNamespace,
  confirmManagementChange,
} from "@repo/platform/engine/modules/billing/management.service";

async function fixture() {
  const organizationId = generateId("org");
  await db
    .insert(schema.organization)
    .values({
      id: organizationId,
      name: "Manage test",
      oblienNamespace: `compute-${organizationId}`,
    });
  return { organizationId, userId: "owner", role: "owner" } as ExecutionContext;
}
async function paidSubscription(ctx: ExecutionContext, servers = 3, included = false, plan: ManagementPlanId = "basic", interval: "monthly" | "annual" = "monthly") {
  const namespace = managementNamespace(ctx.organizationId);
  await repos.managementBilling.ensure(ctx.organizationId, namespace);
  await repos.managementBilling.update(ctx.organizationId, { namespaceReady: true });
  const sub: NonNullable<OblienSubscription> = {
    ...managementOffer(ctx.organizationId, namespace, servers, included, plan, interval),
    tierId: "reseller",
    status: "active",
    billingInterval: interval === "annual" ? "yearly" : "monthly",
    cancelAtPeriodEnd: false,
    canceledAt: null,
    periodStart: new Date(Date.now() - 86400000).toISOString(),
    periodEnd: new Date(Date.now() + 86400000).toISOString(),
  };
  h.subscriptions.set(namespace, sub);
  return sub;
}
beforeEach(() => {
  vi.clearAllMocks();
  h.cloud = true;
  h.target = "cloud-saas";
  h.nodeEnv = "test";
  h.enabled = true;
  h.supported = true;
  h.covered = false;
  h.rejectCoverage = false;
  h.paid = true;
  h.lostResponse = false;
  h.checkouts.clear();
  h.subscriptions.clear();
  h.prepare.mockResolvedValue({});
  h.provider.getCapacityCatalog.mockResolvedValue({ resellerSubscriptionIntervals: ["monthly", "yearly"] });
  h.provider.getCatalog.mockImplementation(async () => ({
    reseller: { serviceOffers: h.supported },
  }));
  h.provider.getSubscription.mockImplementation(async (ns) => ({
    subscription: h.subscriptions.get(ns) ?? null,
  }));
  h.provider.getEntitlement.mockImplementation(async (ns) => {
    if (ns.startsWith("compute-") && h.rejectCoverage) throw Error("Provider unavailable");
    const sub = h.subscriptions.get(ns);
    if (sub?.offer?.billingMode === "monthly") {
      const period = { periodStart: sub.periodStart, periodEnd: sub.periodEnd };
      return {
        namespace: ns, tierId: "capacity", billingMode: "monthly", status: "active", computeCovered: true, ...period,
        capacity: {
          namespace: ns, provider: "stripe", billingMode: "monthly", computeCovered: true,
          capacity: sub.offer.capacity, ...period,
        },
      };
    }
    return {
      namespace: ns,
      tierId: sub ? "reseller" : h.covered ? "pro" : "free",
      billingMode: sub ? "service" : "monthly",
      computeCovered: !sub && h.covered,
      serviceCovered: !!sub && h.paid,
      servicePaidThrough: h.paid ? sub?.periodEnd : null,
      status: (sub && h.paid) || (!sub && h.covered) ? "active" : "canceled",
      periodStart: sub?.periodStart ?? null,
      periodEnd:
        sub?.periodEnd ?? (h.covered ? new Date(Date.now() + 86400000).toISOString() : null),
    };
  });
  h.provider.createCheckout.mockImplementation(async (request: OblienCheckout) => {
    const key = request.idempotencyKey;
    if (!h.checkouts.has(key))
      h.checkouts.set(key, {
        request: structuredClone(request),
        id: `cs_${h.checkouts.size}`,
        expired: false,
        fulfilled: false,
      });
    const item = h.checkouts.get(key)!;
    expect(request).toEqual(item.request);
    if (h.lostResponse) {
      h.lostResponse = false;
      throw Error("Response lost after provider accepted checkout");
    }
    return { checkoutId: item.id, url: `https://checkout.stripe.com/${item.id}` };
  });
  h.provider.getCheckout.mockImplementation(async (ns, id) => {
    const entry = [...h.checkouts.values()].find((e) => e.id === id)!;
    expect(entry.request.namespace).toBe(ns);
    return {
      checkout: {
        status: entry.expired ? "expired" : entry.fulfilled ? "complete" : "open",
        fulfilled: entry.fulfilled,
      },
    };
  });
  h.provider.cancelCheckout.mockImplementation(async (ns, id) => {
    const entry = [...h.checkouts.values()].find((e) => e.id === id)!;
    expect(entry.request.namespace).toBe(ns);
    if (!entry.fulfilled) entry.expired = true;
    return h.provider.getCheckout(ns, id);
  });
  h.provider.cancelSubscription.mockImplementation(async (ns) => {
    const sub = h.subscriptions.get(ns)!;
    sub.cancelAtPeriodEnd = true;
    return { subscription: sub };
  });
});
async function trialFixture() {
  const { userId, orgId } = await seedOwner();
  return { userId, organizationId: orgId, role: "owner" } as ExecutionContext;
}

describe("no-card Manage Basic trial", () => {
  it.each([
    ["2027-01-31", "2027-02-28"],
    ["2028-01-31", "2028-02-29"],
    ["2026-12-23", "2027-01-23"],
  ])("uses one calendar month from %s", (from, to) => {
    const time = "T17:31:01.123Z";
    expect(managementTrialEnd(new Date(from + time)).toISOString()).toBe(to + time);
  });

  it("expires at the calendar deadline and restores the same servers after payment", async ({ onTestFinished }) => {
    const ctx = await trialFixture();
    const org = ctx.organizationId;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2028-01-31T17:31:01.123Z") });
    onTestFinished(() => { vi.useRealTimers(); });
    const deadline = "2028-02-29T17:31:01.123Z";
    expect(await getManagement(ctx)).toMatchObject({ active: false, trial: { status: "eligible" } });
    await expect(assertManagementActive(org)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    const [trial, retry] = await Promise.all([startManagementTrial(ctx), startManagementTrial(ctx)]);
    expect(retry).toEqual(trial);
    expect(trial).toMatchObject({
      active: true, trial: { status: "active", endsAt: deadline }, support: "email", serverLimit: 3,
      cloudIncluded: false, subscription: null, pendingCheckout: false,
    });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.provider.createCheckout).not.toHaveBeenCalled();
    const row = await repos.managementBilling.get(org);
    expect(row).toMatchObject({ namespaceReady: false, verified: null });
    const reminders = await db.select().from(schema.cloudCustomerEmail)
      .where(eq(schema.cloudCustomerEmail.organizationId, org));
    expect(reminders.map(r => (+row!.trialEndsAt! - +r.nextAttemptAt!) / 86_400_000).sort()).toEqual([1, 7]);
    for (const sshHost of ["one.test", "two.test", "three.test"]) {
      await assertManagementAccess(org);
      await repos.server.create({ organizationId: org, sshHost });
    }
    await expect(assertManagementAccess(org)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    const [first] = await repos.server.listManagementSlots(org);
    // Warm the access cache just before expiry. It must not extend the trial.
    vi.setSystemTime(Date.parse(deadline) - 1);
    await assertManagementAccess(org, first!.id);
    vi.setSystemTime(Date.parse(deadline));
    await expect(assertManagementAccess(org, first!.id)).rejects.toMatchObject({
      statusCode: 402, code: "MANAGEMENT_PLAN_REQUIRED",
    });
    expect(await getManagement(ctx)).toMatchObject({
      active: false, serverLimit: 0, connectedServers: 3, trial: { status: "expired", endsAt: deadline },
      subscription: null, pendingCheckout: false,
    });
    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    expect(h.provider.createCheckout).not.toHaveBeenCalled();

    await purchaseManagement(ctx, { servers: 3, idempotencyKey: "basic-after-expiry" });
    await expect(assertManagementAccess(org, first!.id)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    const [checkout] = h.checkouts.values();
    checkout!.fulfilled = true;
    await paidSubscription(ctx);
    await syncManagementBilling(org);
    await assertManagementAccess(org, first!.id);
    expect(await getManagement(ctx)).toMatchObject({ active: true, serverLimit: 3, connectedServers: 3 });
  });

  it("rolls back the claim if saving the reminders fails", async () => {
    const ctx = await trialFixture();
    await getManagement(ctx);
    const reminder = { id: generateId("duplicate"), nextAttemptAt: new Date() };
    await expect(repos.managementBilling.startTrial(
      ctx.organizationId, ctx.userId, managementTrialEnd(new Date()), [reminder, reminder],
    )).rejects.toThrow();
    expect((await getManagement(ctx)).trial).toEqual({ status: "eligible" });
    expect((await startManagementTrial(ctx)).trial?.status).toBe("active");
  });

  it("does not start a trial for included coverage, disabled sales or excess inventory", async () => {
    const ctx = await trialFixture();
    h.enabled = false;
    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    h.enabled = true;
    for (let i = 0; i < 4; i++) {
      await repos.server.create({ organizationId: ctx.organizationId, sshHost: "existing-" + i + ".test" });
    }
    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    const included = await trialFixture();
    await db.update(schema.organization).set({ oblienNamespace: "compute-" + included.organizationId })
      .where(eq(schema.organization.id, included.organizationId));
    h.covered = true;
    expect(await getManagement(included)).toMatchObject({ active: true, cloudIncluded: true });
    await expect(startManagementTrial(included)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    expect(h.provider.createCheckout).not.toHaveBeenCalled();
  });

  it("serializes claims by one verified owner across two organizations", async () => {
    const ctx = await trialFixture();
    const other = { ...await fixture(), userId: ctx.userId };
    await db.insert(schema.member).values({
      id: generateId("mem"), organizationId: other.organizationId, userId: ctx.userId,
      createdAt: new Date(), role: "owner",
    });
    const results = await Promise.allSettled([startManagementTrial(ctx), startManagementTrial(other)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({
      reason: { code: "MANAGEMENT_TRIAL_UNAVAILABLE" },
    });
    const states = await Promise.all([getManagement(ctx), getManagement(other)]);
    expect(states.filter(state => state.active)).toHaveLength(1);
    expect(states.find(state => !state.active)?.trial).toBeUndefined();
  });

  it("checks membership and verification and refuses paid or pending customers", async () => {
    const ctx = await trialFixture();
    const admin = { ...ctx, role: "admin" as const };
    const [ownerRead, adminRead] = await Promise.all([getManagement(ctx), getManagement(admin)]);
    expect(ownerRead.trial?.status).toBe("eligible");
    expect(adminRead.trial).toBeUndefined();
    await expect(startManagementTrial(admin)).rejects.toMatchObject({ statusCode: 403 });
    await expect(startManagementTrial({ ...ctx, userId: (await trialFixture()).userId }))
      .rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, ctx.userId));
    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    const buyer = await trialFixture();
    await purchaseManagement(buyer, { servers: 3, idempotencyKey: "trial-pending-checkout" });
    await expect(startManagementTrial(buyer)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    await cancelManagementCheckout(buyer);
    await paidSubscription(buyer);
    await expect(startManagementTrial(buyer)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
  });

  it("leaves lost paid checkout responses for the normal recovery flow", async () => {
    const ctx = await trialFixture();
    h.lostResponse = true;
    await expect(purchaseManagement(ctx, { servers: 3, idempotencyKey: "trial-lost-checkout" }))
      .rejects.toThrow(/Response lost/);

    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    expect(h.provider.createCheckout).toHaveBeenCalledOnce();
    expect(h.provider.getCheckout).not.toHaveBeenCalled();
    expect((await repos.managementBilling.get(ctx.organizationId))?.checkout?.id).toBeUndefined();

    expect((await getManagement(ctx)).pendingCheckout).toBe(true);
    expect(h.checkouts.size).toBe(1);
  });

  it("still offers the trial after an abandoned checkout but not while a payment settles", async () => {
    const ctx = await trialFixture();
    await purchaseManagement(ctx, { servers: 3, idempotencyKey: "trial-abandoned-checkout" });
    expect(await getManagement(ctx)).toMatchObject({ pendingCheckout: true, trial: { status: "eligible" } });
    // Payment submitted, provider has not granted the plan yet.
    const settled = h.provider.getCheckout.getMockImplementation()!;
    h.provider.getCheckout.mockImplementation(async () => ({ checkout: { status: "complete", fulfilled: false } }));
    const settling = await getManagement(ctx);
    expect(settling.pendingCheckout).toBe(true);
    expect(settling.trial).toBeUndefined();
    await expect(startManagementTrial(ctx)).rejects.toMatchObject({ code: "MANAGEMENT_TRIAL_UNAVAILABLE" });
    h.provider.getCheckout.mockImplementation(settled);
    expect(await cancelManagementCheckout(ctx)).toMatchObject({ pendingCheckout: false, trial: { status: "eligible" } });
    expect(await startManagementTrial(ctx)).toMatchObject({
      active: true, pendingCheckout: false, subscription: null, trial: { status: "active" },
    });
    expect(h.provider.createCheckout).toHaveBeenCalledOnce();
  });

  it("keeps an early upgrade active past the original trial deadline", async ({ onTestFinished }) => {
    const ctx = await trialFixture();
    const trial = await startManagementTrial(ctx);
    if (trial.trial?.status !== "active") throw new Error("Expected an active trial");
    const deadline = Date.parse(trial.trial.endsAt);
    vi.useFakeTimers({ toFake: ["Date"], now: deadline - 3_600_000 });
    onTestFinished(() => { vi.useRealTimers(); });
    expect(await purchaseManagement(ctx, { servers: 3, idempotencyKey: "trial-paid-upgrade" }))
      .toMatchObject({ priceCents: 500 });
    expect((await getManagement(ctx)).trial).toEqual(trial.trial);
    expect((await cancelManagementCheckout(ctx)).trial).toEqual(trial.trial);
    await purchaseManagement(ctx, { plan: "priority", servers: 5, idempotencyKey: "trial-paid-priority" });
    const pending = [...h.checkouts.values()].find(checkout => !checkout.expired);
    pending!.fulfilled = true;
    await paidSubscription(ctx, 5, false, "priority");
    await syncManagementBilling(ctx.organizationId);
    expect((await repos.managementBilling.get(ctx.organizationId))?.trialEndsAt).toBeNull();
    vi.setSystemTime(deadline + 1);
    const paid = await getManagement(ctx);
    expect(paid).toMatchObject({ active: true, support: "priority", serverLimit: 5 });
    expect(paid.trial).toBeUndefined();
    h.paid = false;
    expect((await getManagement(ctx)).active).toBe(false);
  });
});

describe("hosted management lifecycle with real persistence and locks", () => {
  it("refreshes a warm server access cache at both paid and retry deadlines", async ({ onTestFinished }) => {
    const ctx = await fixture();
    const org = ctx.organizationId;
    const namespace = managementNamespace(org);
    const sub = await paidSubscription(ctx);
    const start = Date.parse(sub.periodEnd!);
    const deadline = new Date(start + 15_000).toISOString();
    vi.useFakeTimers({ toFake: ["Date"], now: start - 1000 });
    onTestFinished(() => { vi.useRealTimers(); });
    expect(await getManagement(ctx)).toMatchObject({ active: true, serverLimit: 3 });
    const original = h.provider.getEntitlement.getMockImplementation()!;
    const paidThrough = sub.periodEnd!;
    sub.status = "past_due";
    sub.periodStart = paidThrough;
    sub.periodEnd = new Date(start + 86400000).toISOString();
    h.provider.getEntitlement.mockImplementation(async ns => {
      const snapshot = await original(ns);
      return ns !== namespace ? snapshot : {
        ...snapshot, servicePaidThrough: paidThrough,
        renewalGrace: { version: 1, namespace, eligible: true, state: "grace", phase: "retrying", startsAt: paidThrough, deadline },
      };
    });
    vi.setSystemTime(start);
    expect(await assertManagementActive(org)).toMatchObject({ limit: 3, row: { verified: { periodEnd: deadline } } });
    expect(await getManagement(ctx)).toMatchObject({
      active: true, subscription: { periodEnd: sub.periodEnd, renewalGrace: { phase: "retrying", paidThrough, deadline } },
    });
    await expect(purchaseManagement(ctx, { servers: 4, idempotencyKey: "change-during-retry" }))
      .rejects.toMatchObject({ code: "MANAGEMENT_PAYMENT_PENDING" });
    vi.setSystemTime(new Date(deadline));
    await expect(assertManagementActive(org)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    h.provider.getEntitlement.mockImplementation(original);
    sub.status = "active";
    expect(await getManagement(ctx)).toMatchObject({ active: true, serverLimit: 3 });
    expect((await getManagement(ctx)).subscription?.renewalGrace).toBeUndefined();
  });

  it("shares concurrent plan refreshes for the same organization only", async () => {
    const ctx = await fixture(), other = await fixture();
    await paidSubscription(ctx);
    const [first, second, unrelated] = await Promise.all([
      getManagement(ctx),
      getManagement(ctx),
      getManagement(other),
    ]);
    expect(first).toEqual(second);
    expect(first.active).toBe(true);
    expect(unrelated.active).toBe(false);
    expect(h.provider.getSubscription).toHaveBeenCalledExactlyOnceWith(managementNamespace(ctx.organizationId));
    expect(h.provider.getEntitlement.mock.calls.flat().sort()).toEqual([
      `compute-${ctx.organizationId}`,
      `compute-${other.organizationId}`,
      managementNamespace(ctx.organizationId),
    ].sort());
  });

  it("recovers the same yearly checkout and only activates a verified payment", async () => {
    const ctx = await fixture();
    const input = { servers: 3, interval: "annual" as const, idempotencyKey: "yearly-manage-checkout" };
    const state = await getManagement(ctx);
    expect(state.pricing.annual).toEqual({ basicCents: 5000, priorityCents: 10000, extraServerCents: 3000 });
    h.lostResponse = true;
    await expect(purchaseManagement(ctx, input)).rejects.toThrow(/lost/);
    expect(await getManagement(ctx)).toMatchObject({ active: false, pendingInterval: "annual" });
    expect(await purchaseManagement(ctx, input)).toMatchObject({ kind: "checkout", interval: "annual", priceCents: 5000 });
    expect(h.checkouts.size).toBe(1);
    const checkout = [...h.checkouts.values()][0]!;
    expect(checkout.request).toMatchObject({ billingInterval: "yearly", offer: { unitAmount: 5000, credits: 0 } });
    await expect(purchaseManagement(ctx, { ...input, interval: "monthly" })).rejects.toMatchObject({
      code: "MANAGEMENT_CHECKOUT_PENDING",
    });
    checkout.fulfilled = true;
    await paidSubscription(ctx, 3, false, "basic", "annual");
    expect(await getManagement(ctx)).toMatchObject({
      active: true, pendingCheckout: false, subscription: { priceCents: 5000, interval: "annual" },
    });
  });

  it("keeps paid yearly coverage and the same price when stopping and resuming renewal", async () => {
    const ctx = await fixture();
    const sub = await paidSubscription(ctx, 4, false, "basic", "annual");
    h.provider.resumeSubscription.mockImplementationOnce(async (ns) => {
      const saved = h.subscriptions.get(ns)!;
      saved.cancelAtPeriodEnd = false;
      return { subscription: saved };
    });
    const terms = { priceCents: 8000, interval: "annual", periodEnd: sub.periodEnd };
    expect(await cancelManagementSubscription(ctx)).toMatchObject({
      active: true, serverLimit: 4, subscription: { ...terms, cancelAtPeriodEnd: true },
    });
    expect(await resumeManagementSubscription(ctx)).toMatchObject({
      active: true, serverLimit: 4, subscription: { ...terms, cancelAtPeriodEnd: false },
    });
    expect(h.checkouts.size).toBe(0);
  });

  it("keeps monthly pricing and saved access when the yearly catalog is unreachable", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx);
    h.provider.getCapacityCatalog.mockRejectedValueOnce(new Error("Catalog unavailable"));
    const state = await getManagement(ctx);
    expect(state.active).toBe(true);
    expect(state.pricing.annual).toBeUndefined();
    expect(state.subscription).toMatchObject({ interval: "monthly", priceCents: 500 });
  });

  it("does not create an annual checkout against a monthly-only catalog", async () => {
    const ctx = await fixture();
    h.provider.getCapacityCatalog.mockResolvedValue({ resellerSubscriptionIntervals: ["monthly"] });
    expect((await getManagement(ctx)).pricing.annual).toBeUndefined();
    const input = { servers: 3, idempotencyKey: "manage-old-catalog" };
    await expect(purchaseManagement(ctx, { ...input, interval: "annual" }))
      .rejects.toMatchObject({ code: "MANAGEMENT_ANNUAL_UNAVAILABLE" });
    expect(h.provider.createCheckout).not.toHaveBeenCalled();
    expect(await purchaseManagement(ctx, input)).toMatchObject({ interval: "monthly", priceCents: 500 });
  });

  it("keeps changes on the saved year even if a client omits the interval", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx, 3, false, "basic", "annual");
    const input = { servers: 6, plan: "priority" as const, idempotencyKey: "manage-yearly-upgrade" };
    await expect(purchaseManagement(ctx, { ...input, interval: "monthly" }))
      .rejects.toMatchObject({ code: "MANAGEMENT_INTERVAL_MISMATCH" });
    h.provider.previewPlanChange.mockImplementation(async (_ns, request) => ({
      quote: { id: "annual_quote", next: request.offer, amountDueNow: 2345, effectiveAt: new Date().toISOString() },
    }));
    h.provider.changePlan.mockResolvedValue({ change: { id: "annual_change" } });
    expect(await purchaseManagement(ctx, input)).toMatchObject({
      interval: "annual", priceCents: 13000, amountDueNow: 2345, quoteId: "annual_quote",
    });
    expect(h.provider.previewPlanChange.mock.calls[0]![1].billingInterval).toBe("yearly");
    await confirmManagementChange(ctx, { quoteId: "annual_quote" });
    expect(h.provider.changePlan).toHaveBeenCalledTimes(1);
  });

  it("preserves the annual fee for extras when Compute takes over the base at renewal", async () => {
    const ctx = await fixture();
    const sub = await paidSubscription(ctx, 4, false, "basic", "annual");
    h.covered = true;
    h.provider.previewPlanChange.mockImplementation(async (_ns, request) => ({
      quote: { id: "annual_benefit", next: request.offer, amountDueNow: 0, effectiveAt: sub.periodEnd },
    }));
    await syncManagementBilling(ctx.organizationId);
    expect(h.provider.previewPlanChange.mock.calls[0]![1]).toMatchObject({
      billingInterval: "yearly", offer: { unitAmount: 3000 },
    });
    expect(h.provider.changePlan).toHaveBeenCalledTimes(1);
  });

  it("binds the selected support plan to checkout, retry, payment and tenant ownership", async () => {
    const ctx = await fixture(), other = await fixture();
    const selection = { servers: 5, plan: "priority" as const, idempotencyKey: "priority-checkout-key" };
    expect(await purchaseManagement(ctx, selection)).toMatchObject({ kind: "checkout", monthlyCents: 1000 });
    await purchaseManagement(ctx, selection);
    expect(h.checkouts.size).toBe(1);
    const request = [...h.checkouts.values()][0]!.request;
    for (const value of [request.successUrl, request.cancelUrl]) {
      const url = new URL(value!);
      expect(url.searchParams.get("organizationId")).toBe(ctx.organizationId);
      expect(url.pathname).toBe("/billing/manage");
    }
    expect(request.offer).toMatchObject({ unitAmount: 1000, billingMode: "service", credits: 0 });
    expect(JSON.parse(request.metadata!.openship_management!)).toMatchObject({ plan: "priority", includedServers: 5, supportMonthlyCents: 500 });
    expect(await getManagement(ctx)).toMatchObject({ active: false, support: null, pendingCheckout: true });
    expect(await getManagement(other)).toMatchObject({ active: false, support: null, pendingCheckout: false });
    await expect(purchaseManagement(ctx, { ...selection, plan: "basic" })).rejects.toMatchObject({ code: "MANAGEMENT_CHECKOUT_PENDING" });
    await cancelManagementCheckout(ctx);
    await paidSubscription(ctx, 5, false, "priority");
    expect(await getManagement(ctx)).toMatchObject({ active: true, support: "priority", serverLimit: 5, subscription: { plan: "priority" } });
    h.paid = false;
    expect(await getManagement(ctx)).toMatchObject({ active: false, support: null });
  });
  it("keeps embedded Manage checkout separate from access to the connection form", async () => {
    const ctx = await fixture();
    await purchaseManagement(ctx, { servers: 3, idempotencyKey: "embedded-manage-plan", returnMode: "tab" });
    const request = [...h.checkouts.values()][0]!.request;
    const back = new URL(request.successUrl!);
    expect(back.pathname).toBe("/cloud-billing/return");
    expect(back.search).toBe("");
    expect(request.cancelUrl).toBe(back.href);
    expect(await getManagement(ctx)).toMatchObject({ active: false, pendingCheckout: true });
  });
  it("releases a definitively refused fresh checkout so a later purchase can proceed", async () => {
    const ctx = await fixture();
    h.provider.createCheckout.mockRejectedValueOnce(
      new OperationError("Offer rejected", 400, "OBLIEN_CHECKOUT_REJECTED", {
        checkoutRejected: true,
      }),
    );
    await expect(
      purchaseManagement(ctx, { servers: 3, idempotencyKey: "rejected-checkout-key" }),
    ).rejects.toThrow("Offer rejected");
    expect((await repos.managementBilling.get(ctx.organizationId))?.checkout).toBeNull();
    await expect(
      purchaseManagement(ctx, { servers: 4, idempotencyKey: "corrected-checkout-key" }),
    ).resolves.toMatchObject({ kind: "checkout" });
  });

  it("reuses a Manage checkout created before organization-scoped return links", async () => {
    const ctx = await fixture();
    const selection = { servers: 3, idempotencyKey: "legacy-redirect" };
    await purchaseManagement(ctx, selection);
    const row = (await repos.managementBilling.get(ctx.organizationId))!;
    const request = row.checkout!.request;
    const legacy = { ...request,
      successUrl: request.successUrl!.replace(`organizationId=${ctx.organizationId}&`, ""),
      cancelUrl: request.cancelUrl!.replace(`organizationId=${ctx.organizationId}&`, ""),
    };
    [...h.checkouts.values()][0]!.request = legacy;
    await repos.managementBilling.update(ctx.organizationId, { checkout: { ...row.checkout!, request: legacy } });
    h.provider.createCheckout.mockClear();
    await purchaseManagement(ctx, selection);
    expect(h.provider.createCheckout).toHaveBeenCalledExactlyOnceWith(legacy);
  });
  it("uses the same scoped billing operations through HTTP and native SDKs", async () => {
    const actor = await seedOwner();
    const app = new Hono()
      .onError(handleApiError)
      .route("/api/health", healthRoutes)
      .route("/api/billing", managementBillingRoutes);
    const remote = new OpenshipClient({
      baseUrl: "http://openship.test",
      token: actor.token,
      organizationId: actor.orgId,
      fetch: ((url, init) => app.request(String(url), init)) as typeof fetch,
    });
    const user = (await repos.user.findById(actor.userId))!;
    const ship = createShip({
      platform: getPlatformKernel(),
      identity: { resolve: async () => ({ user, sessionId: "manage-test" }) },
    });
    const native = await ship.scope({ identity: "verified", organizationId: actor.orgId });
    expect(await remote.billing.getManagement()).toEqual(await native.billing.getManagement());
    const trial = await remote.billing.startManagementTrial();
    expect(trial.trial?.status).toBe("active");
    expect(await native.billing.startManagementTrial()).toEqual(trial);
    for (const override of [{ servers: 2 }, { servers: 4 }, { returnMode: "https://outside.test" }, { returnUrl: "https://outside.test" }, { plan: "admin" }, { monthlyCents: 1 }, { supportMonthlyCents: 0 }, { namespace: managementNamespace("other-org") }]) {
      const rejected = await app.request("/api/billing/manage/checkout", { method: "POST",
        headers: { Authorization: `Bearer ${actor.token}`, "X-Organization-Id": actor.orgId, "Content-Type": "application/json" },
        body: JSON.stringify({ servers: 5, plan: "priority", idempotencyKey: "invalid-support-checkout-key", ...override }) });
      expect(rejected.status).toBe(400);
    }
    expect(h.checkouts.size).toBe(0);
    const selection = { servers: 5, plan: "priority" as const, idempotencyKey: "sdk-shared-checkout-key" };
    expect(await remote.billing.purchaseManagement(selection)).toEqual(
      await native.billing.purchaseManagement(selection),
    );
    expect(h.checkouts.size).toBe(1);
    expect((await remote.billing.cancelManagementCheckout()).pendingCheckout).toBe(false);
    expect((await native.billing.getManagement()).pendingCheckout).toBe(false);
    const foreign = await fixture();
    const outside = new OpenshipClient({
      baseUrl: "http://openship.test",
      token: actor.token,
      organizationId: foreign.organizationId,
      fetch: ((url, init) => app.request(String(url), init)) as typeof fetch,
    });
    await expect(outside.billing.getManagement()).rejects.toMatchObject({ statusCode: 403 });
    await expect(outside.billing.startManagementTrial()).rejects.toMatchObject({ statusCode: 403 });
  });
  it("recovers the immutable checkout after a lost response without duplicate payments", async () => {
    const ctx = await fixture();
    h.lostResponse = true;
    await expect(
      purchaseManagement(ctx, { servers: 3, idempotencyKey: "purchase-000000001" }),
    ).rejects.toThrow(/Response lost/);
    expect((await repos.managementBilling.get(ctx.organizationId))?.checkout?.id).toBeUndefined();
    expect((await getManagement(ctx)).pendingCheckout).toBe(true);
    expect(h.checkouts.size).toBe(1);
    await expect(
      purchaseManagement(ctx, { servers: 4, idempotencyKey: "purchase-000000002" }),
    ).rejects.toMatchObject({ code: "MANAGEMENT_CHECKOUT_PENDING" });
    expect((await cancelManagementCheckout(ctx)).pendingCheckout).toBe(false);
    await purchaseManagement(ctx, { servers: 4, idempotencyKey: "purchase-000000003" });
    expect(h.checkouts.size).toBe(2);
    expect(h.prepare).toHaveBeenCalledTimes(1);
  });
  it("serializes concurrent purchases and isolates tenants", async () => {
    const a = await fixture(),
      b = await fixture();
    await Promise.all([
      purchaseManagement(a, { servers: 3, idempotencyKey: "same-purchase-key1" }),
      purchaseManagement(a, { servers: 3, idempotencyKey: "same-purchase-key1" }),
      purchaseManagement(b, { servers: 3, idempotencyKey: "same-purchase-key1" }),
    ]);
    expect(h.checkouts.size).toBe(2);
    await cancelManagementCheckout(a);
    expect((await getManagement(b)).pendingCheckout).toBe(true);
  });
  it("skips the Manage subscription only for local SaaS development and still scopes servers to the workspace", async () => {
    const ctx = await fixture();
    const other = await fixture();
    const server = await repos.server.create({ organizationId: ctx.organizationId, sshHost: "dev.example.test" });
    h.target = "local-saas";
    h.nodeEnv = "development";
    await expect(assertManagementAccess(ctx.organizationId)).resolves.toBeUndefined();
    await expect(assertManagementAccess(ctx.organizationId, server.id)).resolves.toBeUndefined();
    await expect(assertManagementAccess(other.organizationId, server.id)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    expect(h.provider.getEntitlement).not.toHaveBeenCalled();

    h.nodeEnv = "production";
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    h.target = "cloud-saas";
    h.nodeEnv = "development";
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
  });
  it("keeps existing access available with sales disabled and never grants unpaid access", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx);
    h.supported = false;
    expect(await getManagement(ctx)).toMatchObject({
      active: true,
      serverLimit: 3,
      purchasesAvailable: false,
    });
    await expect(
      purchaseManagement(ctx, { servers: 4, idempotencyKey: "purchase-000000004" }),
    ).rejects.toMatchObject({ code: "MANAGEMENT_CHECKOUT_UNAVAILABLE" });
    h.paid = false;
    expect((await getManagement(ctx)).active).toBe(false);
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
  });
  it("includes each OAuth-connected VM without consuming SSH slots or granting an organization plan", async () => {
    const owner = await seedOwner();
    const ctx = { organizationId: owner.orgId, userId: owner.userId, role: "owner" } as ExecutionContext;
    const other = await fixture();
    const included: string[] = [];
    for (const vmId of ["personal-vm", "newly-purchased-vm"]) {
      const grant = await repos.credential.create({
        organizationId: ctx.organizationId, provider: "oblien", name: vmId,
        publicFields: { authorization: "oauth", vmId }, secretsEnc: "test-only",
      });
      const server = await repos.server.attachOblienVm(ctx.organizationId, ctx.userId, grant.id, vmId, vmId);
      included.push(server.id);
      await expect(assertManagementAccess(ctx.organizationId, server.id)).resolves.toBeUndefined();
    }
    expect(h.provider.getEntitlement).not.toHaveBeenCalled();
    expect(await getManagement(ctx)).toMatchObject({ active: false, connectedServers: 0, serverLimit: 0 });
    await expect(assertManagementAccess(other.organizationId, included[0])).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });

    await paidSubscription(ctx);
    await getManagement(ctx);
    for (const sshHost of ["first.example.test", "second.example.test", "third.example.test"]) {
      await expect(assertManagementAccess(ctx.organizationId)).resolves.toBeUndefined();
      await repos.server.create({ organizationId: ctx.organizationId, sshHost });
    }
    expect(await getManagement(ctx)).toMatchObject({ active: true, connectedServers: 3, serverLimit: 3 });
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    h.paid = false;
    await getManagement(ctx);
    for (const id of included) await expect(assertManagementAccess(ctx.organizationId, id)).resolves.toBeUndefined();
  });
  it.each(["monthly", "annual"] as const)("keeps the original Manage terms through %s Compute changes", async interval => {
    const ctx = await fixture();
    const org = ctx.organizationId;
    const namespace = `compute-${org}`;
    const sub = {
      tierId: "reseller", status: "active", cancelAtPeriodEnd: false,
      billingInterval: interval === "annual" ? "yearly" : "monthly",
      periodStart: new Date(Date.now() - 86400000).toISOString(),
      periodEnd: new Date(Date.now() + 86400000).toISOString(),
      offer: subscriptionOffer("hobby", interval),
      metadata: subscriptionMetadata("hobby", org, namespace),
    } satisfies NonNullable<OblienSubscription>;
    h.subscriptions.set(namespace, sub);
    expect(await getManagement(ctx)).toMatchObject({ cloudIncluded: false, serverLimit: 0 });
    await expect(assertManagementAccess(org)).rejects.toMatchObject({ code: "MANAGEMENT_PLAN_REQUIRED" });
    expect(subscriptionMetadata("pro", org, namespace, undefined, sub).openship_manage_basic).toBe("separate");
    await paidSubscription(ctx);
    await syncManagementBilling(org);
    expect(h.provider.cancelSubscription).not.toHaveBeenCalled();
    expect(await getManagement(ctx)).toMatchObject({ cloudIncluded: false, serverLimit: 3 });

    // A pre-split checkout has no saved marker, even after a renewal.
    delete sub.metadata.openship_manage_basic;
    expect(await getManagement(ctx)).toMatchObject({ cloudIncluded: true, serverLimit: 3 });
    sub.metadata = subscriptionMetadata("pro", org, namespace, undefined, sub);
    sub.offer = subscriptionOffer("pro", interval);
    expect(sub.metadata.openship_manage_basic).toBe("included");
    expect(await getManagement(ctx)).toMatchObject({ cloudIncluded: true, serverLimit: 3 });

    // Another, longer-running Compute subscription must not extend the old discount.
    const next = await repos.cloudWorkspace.create({ organizationId: org, name: "New space" });
    const nextNamespace = "new-" + org;
    await repos.cloudWorkspace.setNamespace(next.id, org, nextNamespace);
    h.subscriptions.set(nextNamespace, {
      ...sub,
      periodEnd: new Date(Date.now() + 7 * 86400000).toISOString(),
      metadata: subscriptionMetadata("pro", org, nextNamespace),
    });
    await getManagement(ctx);
    expect((await repos.managementBilling.get(org))?.cloudCoveredUntil?.toISOString()).toBe(sub.periodEnd);
    h.subscriptions.delete(namespace);
    expect(await getManagement(ctx)).toMatchObject({ cloudIncluded: false, serverLimit: 3 });
  });
  it("includes three servers with legacy Cloud, and expires access without modifying any server", async () => {
    const ctx = await fixture();
    h.covered = true;
    expect((await getManagement(ctx)).serverLimit).toBe(3);
    const ids = Array.from({ length: 3 }, () => generateId("srv"));
    for (const id of ids)
      await db
        .insert(schema.servers)
        .values({ id, organizationId: ctx.organizationId, sshHost: "host.example.test" });
    await expect(assertManagementActive(ctx.organizationId)).resolves.toMatchObject({ limit: 3 });
    await expect(assertManagementAccess(ctx.organizationId, ids[0])).resolves.toBeUndefined();
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
    const other = await fixture();
    await expect(assertManagementAccess(other.organizationId, ids[0])).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
    h.covered = false;
    await getManagement(ctx);
    await expect(assertManagementAccess(ctx.organizationId, ids[0])).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
    expect(
      (await repos.server.listByOrganization(ctx.organizationId)).map((s) => s.id).sort(),
    ).toEqual(ids.sort());
  });
  it("stops a duplicate base renewal on Cloud purchase, but preserves the already paid period", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx);
    h.covered = true;
    await syncManagementBilling(ctx.organizationId);
    expect(h.provider.cancelSubscription).toHaveBeenCalledWith(
      managementNamespace(ctx.organizationId),
    );
    expect((await getManagement(ctx)).serverLimit).toBe(3);
  });
  it("does not increase charges after losing Cloud coverage or interpret provider errors as cancellation", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx, 4, true);
    h.rejectCoverage = true;
    await expect(syncManagementBilling(ctx.organizationId)).rejects.toThrow(/Provider unavailable/);
    expect(h.provider.cancelSubscription).not.toHaveBeenCalled();
    h.rejectCoverage = false;
    await syncManagementBilling(ctx.organizationId);
    expect((await getManagement(ctx)).serverLimit).toBe(4);
    expect(h.provider.changePlan).not.toHaveBeenCalled();
  });
  it("rechecks connected-server count before confirming a reduction", async () => {
    const ctx = await fixture();
    await paidSubscription(ctx, 4);
    h.provider.previewPlanChange.mockImplementation(async (_ns, request) => ({
      quote: {
        id: "quote_saved",
        next: request.offer,
        amountDueNow: 0,
        effectiveAt: new Date(Date.now() + 86400000).toISOString(),
      },
    }));
    await purchaseManagement(ctx, { servers: 3, idempotencyKey: "purchase-000000005" });
    for (let i = 0; i < 4; i++)
      await db
        .insert(schema.servers)
        .values({
          id: generateId("srv"),
          organizationId: ctx.organizationId,
          sshHost: "host.example.test",
        });
    await expect(confirmManagementChange(ctx, { quoteId: "quote_saved" })).rejects.toMatchObject({
      code: "MANAGEMENT_SERVERS_IN_USE",
    });
    expect(h.provider.changePlan).not.toHaveBeenCalled();
  });
  it("reserves a scheduled smaller allowance while keeping existing paid servers available", async () => {
    const ctx = await fixture();
    const sub = await paidSubscription(ctx, 4);
    const next = managementOffer(
      ctx.organizationId,
      managementNamespace(ctx.organizationId),
      3,
      false,
    );
    h.provider.previewPlanChange.mockResolvedValue({
      quote: { id: "quote_smaller", next: next.offer, amountDueNow: 0, effectiveAt: sub.periodEnd },
    });
    await purchaseManagement(ctx, { servers: 3, idempotencyKey: "scheduled-reduction-key" });
    sub.pendingChange = {
      id: "change_smaller",
      quoteId: "quote_smaller",
      status: "scheduled",
      next: next.offer,
      effectiveAt: sub.periodEnd,
    } as NonNullable<OblienSubscription>["pendingChange"];
    const ids = Array.from({ length: 3 }, () => generateId("srv"));
    for (const id of ids)
      await db
        .insert(schema.servers)
        .values({ id, organizationId: ctx.organizationId, sshHost: "host.example.test" });
    await getManagement(ctx);
    await expect(assertManagementAccess(ctx.organizationId, ids[0])).resolves.toBeUndefined();
    await expect(assertManagementAccess(ctx.organizationId)).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
  });
});
