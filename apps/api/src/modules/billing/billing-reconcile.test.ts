import { savedOffer as subscriptionOffer, savedMetadata as subscriptionMetadata, savedLimits as planLimits } from "../../../test/helpers/saved-cloud-offer";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  org: {} as Record<string, unknown>,
  entitlement: vi.fn(), subscription: vi.fn(), balance: vi.fn(), defaults: vi.fn(), mirror: vi.fn(), limits: vi.fn(),
  setQuota: vi.fn(), resetQuota: vi.fn(), setDefaultQuota: vi.fn(),
  grant: vi.fn(), binding: vi.fn(),
}));
vi.mock("@repo/platform/engine/config/env", () => ({ env: { CLOUD_MODE: true } }));
vi.mock("@repo/db", () => ({
  repos: { organization: {
    findById: async () => ({ ...h.org }),
    setBillingEntitlement: h.mirror,
  }, cloudWorkspace: {
    listByOrganization: async () => [{ ...h.org, id: "workspace_1", organizationId: "org_1", namespace: h.org.oblienNamespace }],
    findByIdInOrganization: async (id: string, org: string) => id === "workspace_1" && org === "org_1" ? { ...h.org, id, organizationId: org, namespace: h.org.oblienNamespace } : undefined,
    setBillingEntitlement: h.mirror,
  }, billingPlanGrant: { current: h.grant }, cloudDockerWorkspace: { find: h.binding } },
  withAdvisoryLock: async (_key: string, work: () => Promise<unknown>) => work(),
}));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienBillingApi: () => ({ getEntitlement: h.entitlement, getSubscription: h.subscription, getBalance: h.balance, getDefaults: h.defaults }),
  getOblienClient: () => ({ namespaces: { setQuota: h.setQuota, resetQuota: h.resetQuota, setDefaultQuota: h.setDefaultQuota } }),
}));
vi.mock("@repo/platform/engine/lib/cloud-resource-limits", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/cloud-resource-limits")>()),
  syncCloudResourceLimits: h.limits,
}));
import {
  syncOblienEntitlement, reconcileOblienEntitlement, entitlementQuota,
  assertCloudCanDeploy, assertCloudCanSpend, assertNamespaceHasQuota, ensureOblienDefaultQuota, resetAndRegrant, getQuotaState,
} from "@repo/platform/engine/modules/billing/billing-oblien-quota";
import { PRICING } from "@repo/core";
import { oblienEntitlementSchema } from "@repo/platform/engine/lib/oblien-billing-api";
import {
  cloudPlan,
  complimentaryCloudPlan,
} from "@repo/platform/engine/modules/billing/billing-catalog";
import { planGrantPeriod } from "@repo/platform/engine/modules/billing/billing-plan-grants";
import { monthlyCloudBilling, unpaidMonthlyCloudBilling } from "../../../test/helpers/monthly-cloud-offer";

const entitlement = () => ({
  success: true as const, namespace: "os-customer", tierId: "pro", status: "active" as const,
  periodStart: "2026-09-01T00:00:00Z", periodEnd: "2026-10-01T00:00:00Z",
  quota: { limit: 3000, used: 420, balance: 2580 },
});
beforeEach(() => {
  vi.resetAllMocks();
  h.grant.mockResolvedValue(null);
  h.org = { id: "org_1", oblienNamespace: "os-customer", planTierId: "free", subscriptionStatus: "credit_exhausted", currentPeriodStart: null, currentPeriodEnd: null };
  h.entitlement.mockResolvedValue(entitlement());
  h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: {
    tierId: "pro", status: "active", periodStart: "2026-09-01T00:00:00Z", periodEnd: "2026-10-01T00:00:00Z",
    billingInterval: "monthly", cancelAtPeriodEnd: false, canceledAt: null,
  } });
  h.balance.mockResolvedValue({ namespace: "os-customer", balance: 2580, blocking: false });
  h.defaults.mockResolvedValue({ autoApply: true, quotaLimit: 0, overdraft: 0, suspendThreshold: 0, onOverdraftAction: "stop_workspaces" });
});
describe("Oblien-managed entitlements", () => {
  describe("renewal grace on existing managed VMs", () => {
    const ready = { state: "ready", workspaceId: "vm_1", namespace: "os-customer" };

    function useGrace() {
      const state = unpaidMonthlyCloudBilling();
      const capacity = state.entitlement.capacity!;
      state.subscription.status = "active";
      capacity.renewalGrace = {
        version: 1, namespace: capacity.namespace, contractId: capacity.id, fundedPeriodId: "period_1",
        state: "grace", eligible: true, startsAt: capacity.periodEnd, deadline: "2026-11-01T02:00:00Z",
        capabilities: { redeployExistingVm: true },
      };
      h.entitlement.mockResolvedValue(state.entitlement);
      h.subscription.mockResolvedValue({ namespace: capacity.namespace, subscription: state.subscription });
      h.balance.mockResolvedValue({ ...state.balance, blocking: false });
      h.binding.mockResolvedValue(ready);
      return { state, grace: capacity.renewalGrace };
    }

    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date("2026-11-01T01:00:00Z")));
    afterEach(() => vi.useRealTimers());

    it("admits a deployment on the owned VM within the provider's configured window", async () => {
      useGrace();
      await expect(assertCloudCanDeploy("org_1", "workspace_1", "vm_1")).resolves.toBeUndefined();
      expect(h.binding).toHaveBeenCalledWith({ ownerWorkspaceId: "workspace_1" }, "org_1");
      expect(h.limits).not.toHaveBeenCalled();
      await expect(assertCloudCanSpend("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    });

    it("uses the sole workspace binding when preflight has no explicit selector", async () => {
      useGrace();
      await expect(assertCloudCanDeploy("org_1", null, "vm_1")).resolves.toBeUndefined();
      expect(h.binding).toHaveBeenCalledWith({ ownerWorkspaceId: "workspace_1" }, "org_1");
    });

    it.each([
      { status: "canceled" }, { status: "paused" }, { cancelAtPeriodEnd: true },
      { canceledAt: "2026-11-01T00:10:00Z" },
    ])("rejects a stale grace response after a subscription change (%j)", async change => {
      const { state } = useGrace();
      Object.assign(state.subscription, change);
      await expect(assertCloudCanDeploy("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
      expect(h.binding).not.toHaveBeenCalled();
    });

    it.each([
      undefined, { ...ready, state: "provisioning" }, { ...ready, workspaceId: null },
      { ...ready, workspaceId: "another-vm" }, { ...ready, namespace: "another-namespace" },
    ])("requires a ready binding to the selected VM (%j)", async (binding) => {
      useGrace();
      h.binding.mockResolvedValue(binding);
      await expect(assertCloudCanDeploy("org_1", "workspace_1", "vm_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    });

    it.each([false, true])("ignores an unsupported grace proof while preserving paid coverage (%s)", async paid => {
      const { state } = useGrace();
      const { subscription, entitlement, balance } = paid ? monthlyCloudBilling() : state;
      h.entitlement.mockResolvedValue(oblienEntitlementSchema.parse({
        ...entitlement, capacity: { ...entitlement.capacity, renewalGrace: { version: 2 } },
      }));
      h.subscription.mockResolvedValue({ namespace: entitlement.namespace, subscription });
      h.balance.mockResolvedValue({ ...balance, blocking: false });
      const result = assertCloudCanDeploy("org_1", "workspace_1", "vm_1");
      if (paid) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
      expect(h.binding).not.toHaveBeenCalled();
    });

    it("enforces the configured deadline even if the provider response is stale", async () => {
      useGrace();
      vi.setSystemTime(new Date("2026-11-01T02:00:00Z"));
      await expect(assertCloudCanDeploy("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    });

    it("fails closed for another contract, a denied capability or a blocking balance", async () => {
      const { state, grace } = useGrace();
      grace.contractId = "another-contract";
      await expect(assertCloudCanDeploy("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
      grace.contractId = state.entitlement.capacity!.id;
      grace.capabilities.redeployExistingVm = false;
      await expect(assertCloudCanDeploy("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
      grace.capabilities.redeployExistingVm = true;
      h.balance.mockResolvedValue(state.balance);
      await expect(assertCloudCanDeploy("org_1", "workspace_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
      expect(h.binding).not.toHaveBeenCalled();
    });
  });

  function useMonthly() {
    const state = monthlyCloudBilling();
    h.subscription.mockResolvedValue({ namespace: state.entitlement.namespace, subscription: state.subscription });
    h.entitlement.mockResolvedValue(state.entitlement);
    h.balance.mockResolvedValue(state.balance);
    return state;
  }
  it.each([null, 0, -100])("keeps a paid monthly server usable with an old credit balance of %s", async balance => {
    const state = useMonthly();
    state.entitlement.quota = { limit: 0, used: 3500, balance, alert: null };
    h.balance.mockResolvedValue({ ...state.balance, balance });
    expect(await getQuotaState("org_1")).toEqual({ quotaLimit: null, quotaUsed: 0, quotaRemaining: null });
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
    expect(h.setQuota).not.toHaveBeenCalled();
    expect(h.resetQuota).not.toHaveBeenCalled();
  });
  it("keeps paid compute when managed proxy transfer is exhausted", async () => {
    const state = useMonthly();
    state.entitlement.capacity!.network = { service: "managed_proxy_transfer", included: false,
      purchasedBytes: 1024, consumedBytes: 1024, reservedBytes: 0, availableBytes: 0 };
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
  });
  it("requires funded coverage even when the monthly subscription is fully sponsored", async () => {
    const state = useMonthly();
    state.subscription.offer!.unitAmount = 0;
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
    state.entitlement.computeCovered = state.entitlement.capacity!.computeCovered = false;
    state.entitlement.capacity!.status = "payment_required";
    h.balance.mockResolvedValue({ ...state.balance, computeCovered: false });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    expect(h.setQuota).not.toHaveBeenCalled();
    expect(h.resetQuota).not.toHaveBeenCalled();
  });
  it("uses current paid coverage during a renewal payment problem", async () => {
    const state = useMonthly();
    state.subscription.status = "past_due";
    state.entitlement.status = "past_due";
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
  });
  it("honors manual provider suspension during a paid month", async () => {
    const state = useMonthly();
    h.balance.mockResolvedValue({ ...state.balance, blocking: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    // Management remains available so the customer can inspect or clean up.
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
  });
  it.each(["expired", "revoked", "payment_required"] as const)("does not run monthly compute with %s coverage", async status => {
    const state = useMonthly();
    state.entitlement.computeCovered = state.entitlement.capacity!.computeCovered = false;
    state.entitlement.capacity!.status = status;
    h.balance.mockResolvedValue({ ...state.balance, computeCovered: false, blocking: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
  });
  it("fails closed when coverage and the later balance read disagree", async () => {
    const state = useMonthly();
    h.balance.mockResolvedValue({ ...state.balance, billingMode: "payg" });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
  });
  it.each(["active", "past_due"] as const)("allows billing recovery during a %s unpaid renewal without granting compute or credits", async status => {
    const state = unpaidMonthlyCloudBilling();
    state.subscription.status = status;
    h.entitlement.mockResolvedValue(state.entitlement);
    h.subscription.mockResolvedValue({ namespace: state.entitlement.namespace, subscription: state.subscription });
    h.balance.mockResolvedValue(state.balance);
    const result = await syncOblienEntitlement("org_1", { syncResourceLimits: false });
    expect(result).toMatchObject({ tier: "pro", subscription: { status }, entitlement: { status: "canceled", computeCovered: false } });
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ statusCode: 402, code: "CLOUD_BILLING_BLOCKED" });
    expect(h.mirror).toHaveBeenCalledWith("workspace_1", "org_1", "os-customer", {
      planTierId: "pro", subscriptionStatus: "canceled",
      currentPeriodStart: new Date(state.entitlement.periodStart!),
      currentPeriodEnd: new Date(state.entitlement.periodEnd!),
    });
    // A newer balance response alone must not turn old, uncovered capacity into
    // paid compute. Both authoritative reads must confirm the funded month.
    h.balance.mockResolvedValue({ ...state.balance, blocking: false, computeCovered: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ statusCode: 402, code: "CLOUD_BILLING_BLOCKED" });
    expect(h.limits).not.toHaveBeenCalled();
    expect(h.setQuota).not.toHaveBeenCalled();
    expect(h.resetQuota).not.toHaveBeenCalled();
    // Paying the existing renewal restores the provider's funded month; the
    // normal strict validation and compute gate must accept that transition.
    state.subscription.status = "active";
    state.entitlement.status = "active";
    state.entitlement.periodStart = state.entitlement.capacity!.periodStart = state.subscription.periodStart!;
    state.entitlement.periodEnd = state.entitlement.capacity!.periodEnd = state.subscription.periodEnd!;
    state.entitlement.capacity!.status = "active";
    state.entitlement.computeCovered = state.entitlement.capacity!.computeCovered = true;
    h.balance.mockResolvedValue({ ...state.balance, blocking: false, computeCovered: true, paidThrough: state.subscription.periodEnd });
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
  });
  it("keeps complimentary Pro through provider reconciliation while enforcing the real credit balance", async () => {
    const createdAt = new Date(Date.now() - 86_400_000);
    const period = planGrantPeriod(createdAt, new Date());
    h.grant.mockResolvedValue({
      id: "bpg-test", organizationId: "org_1", namespace: "os-customer", planTierId: "pro",
      offer: subscriptionOffer("pro", "monthly"), limits: planLimits("pro"),
      createdAt, expiresAt: null, revokedAt: null, releasedAt: null, appliedPeriodEnd: period.end,
    });
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: "free", periodStart: null, periodEnd: null });
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: null });
    const result = await syncOblienEntitlement("org_1");
    expect(result).toMatchObject({ tier: "pro", subscription: null, grant: { id: "bpg-test" } });
    expect(h.mirror).toHaveBeenCalledWith("workspace_1", "org_1", "os-customer", {
      planTierId: "pro", subscriptionStatus: "active", currentPeriodStart: period.start, currentPeriodEnd: period.end,
    });
    expect(complimentaryCloudPlan(result.grant!)).toMatchObject({ price: { monthly: 0 }, monthlyCredits: 3_500_000 });
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
    h.balance.mockResolvedValue({ namespace: "os-customer", balance: 0, blocking: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    expect(h.resetQuota).not.toHaveBeenCalled();
  });
  it.each(["customDomains", "seats"])("cannot accept a saved offer claiming an unenforced finite %s quota", async (field) => {
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: "reseller" });
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: {
      tierId: "reseller", status: "active", billingInterval: "monthly",
      periodStart: entitlement().periodStart, periodEnd: entitlement().periodEnd,
      cancelAtPeriodEnd: false, canceledAt: null,
      offer: subscriptionOffer("starter", "monthly"),
      metadata: { ...subscriptionMetadata("starter", "org_1", "os-customer"),
        openship_limits: JSON.stringify({ ...planLimits("starter"), [field]: 5 }) },
    } });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "OBLIEN_RESELLER_CONTRACT_INVALID" });
    expect(h.mirror).not.toHaveBeenCalled();
    expect(h.limits).not.toHaveBeenCalled();
  });
  it("reconciles a namespace offer using its paid limits and price after the catalog changes", async () => {
    const saved = {
      tierId: "reseller",
      status: "active" as const,
      billingInterval: "monthly" as const,
      periodStart: entitlement().periodStart,
      periodEnd: entitlement().periodEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      offer: { ...subscriptionOffer("starter", "monthly"), reference: "openship:starter:v2", unitAmount: 1000, credits: 800 },
      metadata: { ...subscriptionMetadata("starter", "org_1", "os-customer"), openship_offer_version: "2" },
    };
    const limits = structuredClone(planLimits("starter"));
    const raw = PRICING.plans.find((plan) => plan.id === "starter")!;
    const original = {
      amount: raw.price.monthly,
      projects: raw.limits.maxProjects,
      credits: raw.billing.creditsPerCycle,
    };
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: "reseller" });
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: saved });
    try {
      raw.price.monthly = 4500;
      raw.limits.maxProjects = 100;
      raw.billing.creditsPerCycle = 9000;
      expect(await syncOblienEntitlement("org_1")).toMatchObject({ tier: "starter", limits });
      expect(h.limits).toHaveBeenCalledWith("os-customer", "starter", saved.offer.resourceLimits);
      expect(await cloudPlan("starter", saved)).toMatchObject({
        price: { monthly: 1000 },
        effectivePrice: { monthly: 1000 },
        monthlyCredits: 800_000,
        limits,
        name: saved.offer.name,
      });
      expect(h.setQuota).not.toHaveBeenCalled();
    } finally {
      raw.price.monthly = original.amount;
      raw.limits.maxProjects = original.projects;
      raw.billing.creditsPerCycle = original.credits;
    }
  });
  it.each([
    "openship_organization",
    "openship_namespace",
    "openship_plan",
    "openship_offer_version",
    "openship_limits",
  ])(
    "refuses a mismatched reseller contract field %s before changing customer state",
    async (field) => {
      const metadata = subscriptionMetadata("starter", "org_1", "os-customer");
      metadata[field] = "foreign-or-invalid";
      h.entitlement.mockResolvedValue({ ...entitlement(), tierId: "reseller" });
      h.subscription.mockResolvedValue({
        namespace: "os-customer",
        subscription: {
          tierId: "reseller",
          status: "active",
          billingInterval: "monthly",
          periodStart: entitlement().periodStart,
          periodEnd: entitlement().periodEnd,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          offer: subscriptionOffer("starter", "monthly"),
          metadata,
        },
      });
      await expect(syncOblienEntitlement("org_1")).rejects.toMatchObject({
        code: "OBLIEN_RESELLER_CONTRACT_INVALID",
      });
      expect(h.mirror).not.toHaveBeenCalled();
      expect(h.limits).not.toHaveBeenCalled();
      expect(h.setQuota).not.toHaveBeenCalled();
    },
  );
  it("allows configured grace using the provider's remaining balance, then blocks at its boundary", async () => {
    h.entitlement.mockResolvedValue({
      ...entitlement(),
      quota: { limit: 3000, used: 3050, balance: 10, overdraft: 60, suspendThreshold: 60 },
    });
    h.balance.mockResolvedValue({ namespace: "os-customer", balance: 10, blocking: false });
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
    h.balance.mockResolvedValue({ namespace: "os-customer", balance: 0, blocking: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({
      code: "CLOUD_BILLING_BLOCKED",
    });
  });
  it("mirrors the paid tier, billing status and exact provider period without writing quotas", async () => {
    const result = await syncOblienEntitlement("org_1");
    expect(result.tier).toBe("pro");
    expect(h.mirror).toHaveBeenCalledWith("workspace_1", "org_1", "os-customer", {
      planTierId: "pro", subscriptionStatus: "active",
      currentPeriodStart: new Date("2026-09-01T00:00:00Z"), currentPeriodEnd: new Date("2026-10-01T00:00:00Z"),
    });
    expect(h.setQuota).not.toHaveBeenCalled();
    expect(h.resetQuota).not.toHaveBeenCalled();
  });
  it("preserves purchased headroom and uncapped balances", () => {
    expect(entitlementQuota({ ...entitlement(), quota: { limit: 3000, used: -500, balance: 3500 } }))
      .toEqual({ quotaLimit: 3_000_000, quotaUsed: -500_000, quotaRemaining: 3_500_000 });
    expect(entitlementQuota({ ...entitlement(), quota: { limit: null, used: 30, balance: null } }))
      .toEqual({ quotaLimit: null, quotaUsed: 30_000, quotaRemaining: null });
  });
  it("does not rewrite state or grant credits on provider failure", async () => {
    h.entitlement.mockRejectedValue(new Error("upstream unavailable"));
    expect(await reconcileOblienEntitlement("org_1")).toBeNull();
    expect(h.mirror).not.toHaveBeenCalled();
    expect(h.setQuota).not.toHaveBeenCalled();
  });
  it("allows management tokens for exhausted customers but refuses new spending", async () => {
    h.entitlement.mockResolvedValue({ ...entitlement(), status: "credit_exhausted" });
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ statusCode: 402 });
  });
  it("checks the live spend gate even when entitlement reports active", async () => {
    h.balance.mockResolvedValue({ balance: -1, blocking: true });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
  });
  it("refuses unexpected unlimited consumer entitlements", async () => {
    h.entitlement.mockResolvedValue({ ...entitlement(), quota: { limit: null, used: 0, balance: null } });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "OBLIEN_NAMESPACE_POLICY_REQUIRED" });
    expect(h.setQuota).not.toHaveBeenCalled();
  });
  it("validates account defaults without replacing provider quotas", async () => {
    await ensureOblienDefaultQuota();
    expect(h.setDefaultQuota).not.toHaveBeenCalled();
    h.defaults.mockResolvedValue({ autoApply: false, quotaLimit: null, onOverdraftAction: "block" });
    await expect(ensureOblienDefaultQuota()).rejects.toMatchObject({ code: "OBLIEN_DEFAULT_POLICY_REQUIRED" });
  });
  it("cannot run a legacy free-credit anniversary reset", async () => {
    await expect(resetAndRegrant("org_1", "pro")).rejects.toMatchObject({ code: "OBLIEN_MANAGED_BILLING" });
    expect(h.resetQuota).not.toHaveBeenCalled();
  });
  it.each([
    { quotaLimit: null }, { quotaLimit: 1000 }, { overdraft: 1 }, { suspendThreshold: null }, { suspendThreshold: 1 }, { autoApply: false },
  ])("requires zero-credit onboarding without altering paid policies: %j", async change => {
    h.defaults.mockResolvedValue({ autoApply: true, quotaLimit: 0, overdraft: 0, suspendThreshold: 0, onOverdraftAction: "stop_workspaces", ...change });
    await expect(ensureOblienDefaultQuota()).rejects.toMatchObject({ code: "OBLIEN_DEFAULT_POLICY_REQUIRED" });
    expect(h.setQuota).not.toHaveBeenCalled();
    expect(h.setDefaultQuota).not.toHaveBeenCalled();
  });
  it.each([0, 500, null])("never grants Cloud deployment from unsubscribed credits (%s)", async limit => {
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: null });
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: null, status: "active", periodStart: null, periodEnd: null, quota: { limit, used: 0, balance: limit } });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ statusCode: 402, code: "CLOUD_BILLING_BLOCKED" });
    expect(h.limits).not.toHaveBeenCalled();
    expect(h.setQuota).not.toHaveBeenCalled();
  });
  it("rejects an owner's paid entitlement echoed under an unsubscribed namespace", async () => {
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: null });
    await expect(syncOblienEntitlement("org_1")).rejects.toMatchObject({ code: "OBLIEN_ENTITLEMENT_MISMATCH" });
    expect(h.mirror).not.toHaveBeenCalled();
    expect(h.limits).not.toHaveBeenCalled();
  });
  it("rejects a paid entitlement for a different subscription tier or period", async () => {
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: "scale" });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "OBLIEN_ENTITLEMENT_MISMATCH" });
    h.entitlement.mockResolvedValue({ ...entitlement(), periodEnd: "2026-11-01T00:00:00Z" });
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "OBLIEN_ENTITLEMENT_MISMATCH" });
    expect(h.mirror).not.toHaveBeenCalled();
  });
  it("applies provider resource caps before mirroring paid access", async () => {
    h.limits.mockRejectedValue(new Error("resource policy unavailable"));
    await expect(assertCloudCanSpend("org_1")).rejects.toThrow("resource policy unavailable");
    expect(h.limits).toHaveBeenCalledWith("os-customer", "pro", expect.any(Object));
    expect(h.mirror).not.toHaveBeenCalled();
  });
  it("allows billing reads without resource-policy writes while keeping the spend gate enforced", async () => {
    h.limits.mockRejectedValue(new Error("resource policy unavailable"));
    await expect(syncOblienEntitlement("org_1", { syncResourceLimits: false })).resolves.toMatchObject({ tier: "pro" });
    await expect(getQuotaState("org_1")).resolves.toEqual({ quotaLimit: 3_000_000, quotaUsed: 420_000, quotaRemaining: 2_580_000 });
    expect(h.limits).not.toHaveBeenCalled();
    await expect(assertCloudCanSpend("org_1")).rejects.toThrow("resource policy unavailable");
    expect(h.limits).toHaveBeenCalledWith("os-customer", "pro", expect.any(Object));
  });
  it("does not require resource writes to inspect an exhausted account", async () => {
    h.entitlement.mockResolvedValue({ ...entitlement(), status: "credit_exhausted" });
    await assertNamespaceHasQuota("org_1");
    expect(h.limits).not.toHaveBeenCalled();
  });
  it("keeps a cancel-at-period-end subscription usable until its period ends", async () => {
    const state = await h.subscription();
    h.subscription.mockResolvedValue({ ...state, subscription: { ...state.subscription, cancelAtPeriodEnd: true, canceledAt: "2026-09-17T00:00:00Z" } });
    await expect(assertCloudCanSpend("org_1")).resolves.toBeUndefined();
  });
  it.each(["canceled", "past_due"])("retains %s inspection access without allowing spending", async status => {
    const state = await h.subscription();
    h.subscription.mockResolvedValue({ ...state, subscription: { ...state.subscription, status } });
    h.entitlement.mockResolvedValue({ ...entitlement(), status });
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
    expect(h.limits).not.toHaveBeenCalled();
  });
  it("accepts a free namespace without a subscription or borrowed paid period", async () => {
    h.subscription.mockResolvedValue({ namespace: "os-customer", subscription: null });
    h.entitlement.mockResolvedValue({ ...entitlement(), tierId: null, periodStart: null, periodEnd: null, status: "credit_exhausted", quota: { limit: 0, used: 0, balance: 0 } });
    await expect(assertNamespaceHasQuota("org_1")).resolves.toBeUndefined();
    await expect(assertCloudCanSpend("org_1")).rejects.toMatchObject({ code: "CLOUD_BILLING_BLOCKED" });
  });
});
