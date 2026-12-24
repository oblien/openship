import { describe, it, expect, vi } from "vitest";
import { createReferralOperations } from "../src/referrals";
import type { Authorization } from "../src/authorization";
import { freezeContext } from "../src/context";
import { OblienBillingApi } from "../src/engine/lib/oblien-billing-api";
import {
  callReferralProvider,
  referralParticipantKey,
  unavailableReferralOverview,
} from "../src/engine/modules/referrals/referral-provider";
import { referralCheckoutBinding } from "../src/engine/modules/referrals/referral-checkout";
import {
  runReferralOperator,
  readReferralPayoutQueue,
} from "../src/engine/modules/referrals/referral.operator";
import { CreateSubscriptionBody, CreateTopupBody, parseInput } from "@repo/contracts";

const id = "18f9eda9-6310-4440-a115-7907da5c485b";
const ctx = freezeContext({
  userId: "alice",
  user: { id: "alice", email: "alice@example.test", name: null },
  organizationId: "team",
  sessionId: "session",
  sessionKind: "cookie",
  membershipId: "member",
  role: "member",
  clientIp: null,
  userAgent: null,
  traceId: "trace",
});
const scope = { namespace: "openship", participantKey: referralParticipantKey("alice") };
const envelope = (data: unknown) => ({ success: true, scope, data });

describe("personal referral authority", () => {
  const setup = () => {
    const overview = vi.fn(async () => unavailableReferralOverview());
    const enroll = vi.fn(async () => unavailableReferralOverview());
    const resolveScope = vi.fn(async () => ctx);
    const authorization = {
      authorize: vi.fn(),
      resolveScope,
      checkPermission: vi.fn(),
      checkPermissionOnResource: vi.fn(),
    } as Authorization;
    return {
      overview,
      enroll,
      resolveScope,
      operations: createReferralOperations(authorization, {
        collection: { overview, enroll } as never,
      }),
    };
  };
  it("uses the authenticated person even when they are only a team member", async () => {
    const h = setup();
    await h.operations.overview(ctx);
    expect(h.overview).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "alice", organizationId: "team", role: "member" }),
      undefined,
    );
    h.resolveScope.mockRejectedValueOnce(new Error("Membership revoked"));
    await expect(h.operations.overview(ctx)).rejects.toThrow("Membership revoked");
    expect(h.overview).toHaveBeenCalledTimes(1);
  });
  it("rejects project and organization credentials and read-only writes", async () => {
    const h = setup();
    for (const patch of [
      { tokenScope: { tokenId: "project" } },
      { credential: { organizationId: "team", readOnly: false } },
    ])
      await expect(h.operations.overview({ ...ctx, ...patch })).rejects.toMatchObject({
        code: "AFFILIATE_ACCOUNT_REQUIRED",
      });
    await expect(
      h.operations.enroll({ ...ctx, credential: { organizationId: null, readOnly: true } }),
    ).rejects.toMatchObject({ code: "TOKEN_READ_ONLY" });
    expect(h.overview).not.toHaveBeenCalled();
    expect(h.enroll).not.toHaveBeenCalled();
  });
});

describe("provider boundary", () => {
  it("binds every operation and rejects another participant or namespace", async () => {
    const billing = {
      referralRequest: vi.fn(async () => envelope(unavailableReferralOverview())),
    };
    const result = await callReferralProvider(
      billing,
      scope,
      "https://app.openship.test",
      "overview",
    );
    expect(result.available).toBe(true);
    expect(billing.referralRequest).toHaveBeenCalledWith(
      "GET",
      "/billing/affiliates/reseller/overview",
      scope,
    );
    for (const changed of [
      { ...scope, namespace: "other" },
      { ...scope, participantKey: referralParticipantKey("bob") },
    ]) {
      billing.referralRequest.mockResolvedValueOnce({
        ...envelope(unavailableReferralOverview()),
        scope: changed,
      });
      await expect(
        callReferralProvider(billing, scope, "https://app.openship.test", "overview"),
      ).rejects.toMatchObject({ code: "AFFILIATE_PROVIDER_SCOPE_MISMATCH" });
    }
  });
  const providerOffer = {
    id,
    code: "AF-0123456789",
    url: "https://evil.test",
    name: "Share",
    productId: "vm_compute",
    planId: null,
    commissionBps: 2000,
    discountBps: 500,
    durationMonths: 12,
    status: "active",
    createdAt: "2026-11-19T00:00:00.000Z",
    expiresAt: null,
    revokedAt: null,
    user_id: "provider-secret",
    participant_key: "private",
    wallet: 1000000,
  };
  const dashboardUrl = "https://app.openship.test";

  it.each(["createOffer", "revokeOffer"] as const)(
    "accepts the v2 product and keeps private fields out of %s",
    async (operation) => {
      const billing = { referralRequest: vi.fn(async () => envelope(providerOffer)) };
      const result = await callReferralProvider(billing, scope, dashboardUrl, operation, { id });
      expect(result).toMatchObject({
        productId: "vm_compute",
        url: "https://app.openship.test/r/AF-0123456789",
      });
      expect(result).not.toHaveProperty("user_id");
      expect(result).not.toHaveProperty("wallet");
      expect(result).not.toHaveProperty("participant_key");
    },
  );

  it("keeps the deletion capability and validates the scoped deletion receipt", async () => {
    const revoked = { ...providerOffer, status: "revoked", canDelete: true };
    const request = vi.fn().mockResolvedValueOnce(envelope({ items: [revoked], total: 1 }));
    const billing = { referralRequest: request };
    const links = await callReferralProvider(billing, scope, dashboardUrl, "offers");
    expect(links.items[0]).toMatchObject({ id, status: "revoked", canDelete: true });
    const remove = () => callReferralProvider(billing, scope, dashboardUrl, "deleteOffer", { id });
    request.mockResolvedValueOnce(envelope({ id, deleted: true, wallet: "private" }));
    await expect(remove()).resolves.toEqual({ id, deleted: true });
    expect(request).toHaveBeenLastCalledWith(
      "POST",
      `/billing/affiliates/reseller/offers/${id}/delete`,
      { ...scope, input: {} },
    );
    for (const invalid of [
      { ...envelope({ id, deleted: true }), scope: { ...scope, participantKey: "other" } },
      envelope({ id: "df6cc8e5-78f5-42ea-be4d-32a4dffb7667", deleted: true }),
      envelope({ id, deleted: false }),
    ]) {
      request.mockResolvedValueOnce(invalid);
      await expect(remove()).rejects.toMatchObject({ statusCode: 502 });
    }
  });

  function deleteWithTransport(fetcher: () => Promise<Response>) {
    const billing = new OblienBillingApi({
      baseUrl: "https://api.example.test/v2",
      clientId: "test-client",
      clientSecret: "test-secret",
      fetch: fetcher as typeof fetch,
    });
    return callReferralProvider(billing, scope, dashboardUrl, "deleteOffer", { id });
  }

  it("sends the same scoped request to Oblien on a deletion retry", async () => {
    const receipt = { id, deleted: true };
    const fetcher = vi.fn(async () => Response.json(envelope(receipt)));
    for (const attempt of [1, 2]) {
      await expect(deleteWithTransport(fetcher)).resolves.toEqual(receipt);
      expect(fetcher).toHaveBeenNthCalledWith(
        attempt,
        `https://api.example.test/v2/billing/affiliates/reseller/offers/${id}/delete`,
        expect.objectContaining({
          method: "POST",
          redirect: "error",
          headers: expect.objectContaining({
            "X-Client-ID": "test-client",
            "X-Client-Secret": "test-secret",
          }),
          body: JSON.stringify({ ...scope, input: {} }),
        }),
      );
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [409, "affiliate_offer_active", "Revoke this referral link before deleting it."],
    [404, "affiliate_not_found", "This referral record was not found for your account."],
  ] as const)(
    "reports a safe message for an Oblien %i on delete",
    async (status, code, message) => {
      const fetcher = async () =>
        Response.json({ success: false, code, message: "private details" }, { status });
      await expect(deleteWithTransport(fetcher)).rejects.toMatchObject({
        statusCode: status,
        message,
      });
    },
  );

  it("rejects another participant's offers before projecting links", async () => {
    const billing = {
      referralRequest: async () => ({
        success: true,
        scope: { ...scope, participantKey: referralParticipantKey("bob") },
        data: { total: 1, items: [providerOffer] },
      }),
    };
    await expect(callReferralProvider(billing, scope, dashboardUrl, "offers")).rejects.toMatchObject({
      code: "AFFILIATE_PROVIDER_SCOPE_MISMATCH",
    });
  });

  it("lists v2 offers and rejects other product IDs", async () => {
    const billing = {
      referralRequest: vi.fn(async () => envelope({ total: 1, items: [providerOffer] })),
    };
    const result = await callReferralProvider(billing, scope, dashboardUrl, "offers");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      productId: "vm_compute",
      url: "https://app.openship.test/r/AF-0123456789",
    });
    expect(result.items[0]).not.toHaveProperty("wallet");

    for (const productId of ["workspace_vm", "unrelated_product"]) {
      billing.referralRequest.mockResolvedValueOnce(
        envelope({ total: 1, items: [{ ...providerOffer, productId }] }),
      );
      await expect(callReferralProvider(billing, scope, dashboardUrl, "offers")).rejects.toMatchObject({
        code: "AFFILIATE_PROVIDER_RESPONSE_INVALID",
      });
    }
  });

  it("keeps referred customers visible after the provider product rename", async () => {
    const billing = {
      referralRequest: async () =>
        envelope({
          total: 1,
          items: [{
            id,
            offerId: id,
            customer: "Customer",
            productId: "vm_compute",
            planId: null,
            status: "active",
            paidThrough: null,
            autoRenew: true,
            nextRenewalAt: null,
            joinedAt: "2026-11-19T00:00:00.000Z",
            rewardsUntil: null,
            lastPaymentAt: null,
            paidCycles: 1,
            earned: 200,
            currency: "usd",
          }],
        }),
    };
    const result = await callReferralProvider(billing, scope, dashboardUrl, "referrals");
    expect(result.items).toMatchObject([{ productId: "vm_compute", earned: 200 }]);
  });

  it("fails closed on incomplete monetary totals", async () => {
    await expect(
      callReferralProvider(
        { referralRequest: async () => envelope({ summary: { available: 10000 } }) },
        scope,
        "https://app.openship.test",
        "overview",
      ),
    ).rejects.toMatchObject({ code: "AFFILIATE_PROVIDER_RESPONSE_INVALID" });
  });
});

describe("ordinary checkout attribution", () => {
  const input = {
    enabled: true,
    namespace: "openship",
    userId: "buyer",
    memberIds: ["owner", "buyer"],
    offer: { billingMode: "monthly", unitAmount: 12000 },
    interval: "annual" as const,
    referralCode: "AF-0123456789",
  };
  it("stores verified buyer and workspace identities for monthly and annual compute", () => {
    expect(referralCheckoutBinding(input)).toEqual({
      affiliateCode: input.referralCode,
      affiliateBuyer: {
        namespace: "openship",
        buyerKey: referralParticipantKey("buyer"),
        relatedKeys: [referralParticipantKey("owner"), referralParticipantKey("buyer")],
      },
    });
    expect(
      referralCheckoutBinding({
        ...input,
        interval: "monthly",
        offer: { ...input.offer, unitAmount: 1000 },
      }),
    ).toHaveProperty("affiliateBuyer");
  });
  it("keeps Manage, PAYG, disabled programs and cheaper compute ineligible without changing normal checkout", () => {
    for (const patch of [
      { enabled: false },
      { offer: { billingMode: "service", unitAmount: 2000 } },
      { offer: { billingMode: "payg", unitAmount: 5000 } },
      { offer: { billingMode: "monthly", unitAmount: 11999 } },
    ]) {
      expect(() => referralCheckoutBinding({ ...input, ...patch })).toThrow();
      expect(referralCheckoutBinding({ ...input, ...patch, referralCode: undefined })).toEqual(
        {},
      );
    }
  });
  it("never accepts buyer identity or commercial rules through the public purchase contract", () => {
    const purchase = {
      planTierId: "hobby",
      interval: "annual",
      affiliateCode: input.referralCode,
    };
    expect(parseInput(CreateSubscriptionBody, purchase)).toEqual(purchase);
    for (const field of ["affiliateBuyer", "participantKey", "commissionBps", "discountBps"])
      expect(() =>
        parseInput(CreateSubscriptionBody, { ...purchase, [field]: "forged" }),
      ).toThrow();
    expect(() =>
      parseInput(CreateTopupBody, { packId: "extra", affiliateCode: input.referralCode }),
    ).toThrow();
  });
});

it("operator controls require a reason and bind the target by server-resolved user identity", async () => {
  const billing = {
    referralRequest: vi.fn(async () => envelope({ enabled: true, payoutMinimumCents: 5000 })),
  };
  const target = {
    userId: "alice",
    namespace: "openship",
    dashboardUrl: "https://app.openship.test",
  };
  await expect(
    runReferralOperator({ command: "configure", minimumCents: 1, enabled: true }, target, billing),
  ).rejects.toThrow();
  expect(billing.referralRequest).not.toHaveBeenCalled();
  await runReferralOperator(
    {
      command: "configure",
      minimumCents: 5000,
      enabled: true,
      operator: "finance",
      reason: "Approved",
    },
    target,
    billing,
  );
  expect(billing.referralRequest).toHaveBeenCalledWith(
    "POST",
    "/billing/affiliates/reseller/participant",
    {
      ...scope,
      input: { payoutMinimumCents: 5000, enabled: true, operator: "finance", reason: "Approved" },
    },
  );
});

describe("trusted payout review", () => {
  const row = {
    id,
    participantKey: scope.participantKey,
    amountCents: 5000,
    currency: "usd",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentReference: null,
    reviewedBy: null,
    reviewReason: null,
  };
  it("reads a bounded program queue, validating scope and financial records", async () => {
    const data = { items: [row], total: 1 };
    const billing = {
      referralRequest: vi.fn(async () => ({
        success: true,
        scope: { namespace: "openship" },
        data,
      })),
    };
    expect(await readReferralPayoutQueue({}, "openship", billing)).toEqual(data);
    expect(billing.referralRequest).toHaveBeenCalledExactlyOnceWith(
      "GET",
      "/billing/affiliates/reseller/payouts/queue",
      {
        namespace: "openship",
        status: "pending",
        limit: 25,
        offset: 0,
      },
    );
    billing.referralRequest.mockResolvedValueOnce({
      success: true,
      scope: { namespace: "mindwire" },
      data,
    });
    await expect(readReferralPayoutQueue({}, "openship", billing)).rejects.toMatchObject({
      code: "AFFILIATE_PROVIDER_SCOPE_MISMATCH",
    });
    billing.referralRequest.mockResolvedValueOnce({
      success: true,
      scope: { namespace: "openship" },
      data: {
        items: [{ ...row, amountCents: -1 }],
        total: 1,
      },
    });
    await expect(readReferralPayoutQueue({}, "openship", billing)).rejects.toMatchObject({
      code: "AFFILIATE_PROVIDER_RESPONSE_INVALID",
    });
  });
  it("rejects unbounded or forged queue selectors before provider access", async () => {
    const billing = { referralRequest: vi.fn() };
    for (const input of [
      { limit: 101 },
      { offset: -1 },
      { status: "all" },
      { participantKey: "forged" },
      { namespace: "another" },
    ])
      await expect(readReferralPayoutQueue(input, "openship", billing)).rejects.toThrow();
    expect(billing.referralRequest).not.toHaveBeenCalled();
  });
  it("can reconcile a deleted account by its participant key without accepting ambiguous targets", async () => {
    const command = {
      command: "paid",
      payoutId: id,
      paymentReference: "bank-transfer-recorded",
      operator: "finance",
      reason: "Transfer completed before account deletion",
    };
    const target = {
      namespace: "openship",
      dashboardUrl: "https://app.openship.test",
      participantKey: scope.participantKey,
    };
    const billing = { referralRequest: vi.fn(async () => envelope({ ...row, status: "paid" })) };
    await runReferralOperator(command, target, billing);
    expect(billing.referralRequest).toHaveBeenCalledWith(
      "POST",
      `/billing/affiliates/reseller/payouts/${id}/review`,
      {
        ...scope,
        input: {
          status: "paid",
          paymentReference: command.paymentReference,
          operator: "finance",
          reason: command.reason,
        },
      },
    );
    billing.referralRequest.mockClear();
    for (const changed of [
      { ...target, userId: "alice" },
      { ...target, participantKey: undefined },
      { ...target, participantKey: "../other" },
    ])
      await expect(runReferralOperator(command, changed, billing)).rejects.toThrow();
    expect(billing.referralRequest).not.toHaveBeenCalled();
  });
});
