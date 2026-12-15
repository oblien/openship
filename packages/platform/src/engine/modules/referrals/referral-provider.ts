import { createHash } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import {
  ReferralOperationSchemas,
  AppError,
  isRecord,
  parseInput,
  type ReferralOperations,
  type ReferralOverview,
} from "@repo/contracts";
import type { OblienBillingApi } from "../../lib/oblien-billing-api";

// Persisted provider identity: this prefix must stay stable across branding changes.
export const REFERRAL_PARTICIPANT_PREFIX = "openship:affiliate:v1:";
export const referralParticipantKey = (userId: string) =>
  createHash("sha256").update(`${REFERRAL_PARTICIPANT_PREFIX}${userId}`).digest("hex");
export function unavailableReferralOverview(): ReferralOverview {
  return {
    available: false,
    program: { version: 1, policies: [] },
    member: null,
    summary: {
      currency: "usd",
      earned: 0,
      reversed: 0,
      credited: 0,
      available: 0,
      reserved: 0,
      paid: 0,
      referrals: 0,
      converted: 0,
    },
  };
}
const endpoints = {
  overview: "overview",
  enroll: "enroll",
  offers: "offers",
  createOffer: "offers",
  revokeOffer: "offers",
  referrals: "referrals",
  payments: "referrals",
  payouts: "payouts",
  requestPayout: "payouts",
  setPayoutDestination: "payout-destination",
  cancelPayout: "payouts",
} as const;

// Oblien may still return its original VM product ID for reseller referrals.
// Only translate that exact ID on the way in. The shared contract stays v2.
export function readReferralTerms(value: unknown) {
  return isRecord(value) && value.productId === "workspace_vm"
    ? { ...value, productId: "vm_compute" }
    : value;
}

/** Provider is the financial authority. Identity is bound before projecting any records. */
export async function callReferralProvider<K extends keyof ReferralOperations>(
  billing: Pick<OblienBillingApi, "referralRequest">,
  scope: { namespace: string; participantKey: string },
  dashboardUrl: string,
  operation: K,
  input: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<ReferralOperations[K]>>> {
  const spec = ReferralOperationSchemas[operation];
  const method = spec.action === "read" ? "GET" : "POST";
  const { id, ...rest } = input;
  const suffix =
    operation === "revokeOffer"
      ? `/${id}/revoke`
      : operation === "cancelPayout"
        ? `/${id}/cancel`
        : operation === "payments"
          ? `/${id}/payments`
          : "";
  const response = await billing.referralRequest(
    method,
    `/billing/affiliates/reseller/${endpoints[operation]}${suffix}`,
    method === "GET" ? { ...rest, ...scope } : { ...scope, input: rest },
  );
  if (
    !isRecord(response) ||
    response.success !== true ||
    !isRecord(response.scope) ||
    response.scope.namespace !== scope.namespace ||
    response.scope.participantKey !== scope.participantKey ||
    !isRecord(response.data)
  )
    throw new AppError(
      "Referral data could not be verified. Please retry.",
      502,
      "AFFILIATE_PROVIDER_SCOPE_MISMATCH",
    );
  const { data } = response;
  let output: unknown = data;
  const link = (value: unknown) => {
    const offer = readReferralTerms(value);
    if (!isRecord(offer) || typeof offer.code !== "string") return offer;
    return { ...offer, url: new URL(`/r/${encodeURIComponent(offer.code)}`, dashboardUrl).href };
  };
  if (operation === "overview" || operation === "enroll") output = { ...data, available: true };
  else if (operation === "createOffer" || operation === "revokeOffer") output = link(data);
  else if ((operation === "offers" || operation === "referrals") && Array.isArray(data.items))
    output = { ...data, items: data.items.map(operation === "offers" ? link : readReferralTerms) };
  try {
    // Drop provider namespace, beneficiary, wallet and provider payment identifiers.
    return parseInput(spec.output, Value.Clean(spec.output, structuredClone(output))) as Awaited<
      ReturnType<ReferralOperations[K]>
    >;
  } catch {
    throw new AppError(
      "Referral data could not be verified. Please retry.",
      502,
      "AFFILIATE_PROVIDER_RESPONSE_INVALID",
    );
  }
}
