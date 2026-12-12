import { createHmac, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { AppError, PLAN_IDS } from "@repo/core";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { checkPermission } from "../../lib/authorization";
import { cloudBillingOwner } from "../../lib/cloud-workspace-scope";
import { customSubscriptionOffer } from "./billing-custom-offer";
import { subscriptionOffer } from "./billing-catalog";
import { assertBillingEnabled, createCheckoutSession } from "./billing.service";

const audience = "openship.namespace-purchase";
const key = () => createHmac("sha256", env.BETTER_AUTH_SECRET).update(audience).digest();
const id = z.string().min(1).max(255);
const binding = z.object({
  sub: id,
  org: id,
  workspace: id,
  namespace: id,
  jti: z.uuid(),
  exp: z.number(),
});
const unit = z.number().int().positive().max(2147483647);
const size = z.strictObject({ vcpus: unit, memoryMb: unit, diskGb: unit });
const input = z.strictObject({
  namespace: id,
  selection: z.union([
    z.strictObject({ offer: z.string().min(1).max(64), size }),
    z.strictObject({ custom: size }),
  ]),
  quote: z.strictObject({ reference: id, monthlyCents: unit }).optional(),
});
const denied = () =>
  new AppError("Open a fresh VM purchase link.", 403, "NAMESPACE_PURCHASE_DENIED");

export function issuePurchaseTicket(ctx: ExecutionContext, workspace: string, namespace: string) {
  return new SignJWT({ org: ctx.organizationId, workspace, namespace })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(audience)
    .setSubject(ctx.userId)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("32m")
    .sign(key());
}

export async function namespacePurchase(
  authorization: string | undefined,
  readBody: () => Promise<unknown>,
) {
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_.-]{32,4096})$/)?.[1];
  if (!token) throw denied();
  const checked = await jwtVerify(token, key(), { algorithms: ["HS256"], audience }).catch(() => {
    throw denied();
  });
  const grant = binding.parse(checked.payload);
  const body = input.safeParse(await readBody());
  if (!body.success) throw new AppError("Invalid VM selection.", 400, "INVALID_VM_SELECTION");
  const { namespace, selection, quote } = body.data;
  if (
    namespace !== grant.namespace ||
    !(await checkPermission(grant.sub, grant.org, {
      resourceType: "billing",
      resourceId: "*",
      action: "admin",
    }))
  )
    throw denied();
  assertBillingEnabled();
  const { workspace, namespace: current } = await cloudBillingOwner(grant.org, grant.workspace);
  if (
    current !== namespace ||
    workspace?.id !== grant.workspace ||
    workspace.deletionInProgress ||
    workspace.planTierId !== "free"
  )
    throw denied();
  const resources =
    "custom" in selection
      ? {
          cpuCores: selection.custom.vcpus,
          memoryMb: selection.custom.memoryMb,
          diskGb: selection.custom.diskGb,
        }
      : undefined;
  const custom = resources && customSubscriptionOffer(resources);
  const tier =
    custom?.quote.basePlanTierId ??
    PLAN_IDS.find((id) => "offer" in selection && id === selection.offer);
  if (!tier || tier === "free" || tier === "enterprise")
    throw new AppError("Choose an available VM.", 400, "INVALID_VM_SELECTION");
  const offer = custom?.offer ?? subscriptionOffer(tier, "monthly");
  const wanted = "offer" in selection ? selection.size : selection.custom;
  if (
    !offer.capacity ||
    offer.capacity.workspaces !== 1 ||
    offer.capacity.vcpus !== wanted.vcpus ||
    offer.capacity.memoryMb !== wanted.memoryMb ||
    offer.capacity.diskGb !== wanted.diskGb
  )
    throw new AppError(
      "The VM configuration has changed. Open a fresh purchase link.",
      409,
      "BILLING_QUOTE_CHANGED",
    );
  const price = { reference: offer.reference!, monthlyCents: offer.unitAmount };
  if (!quote) return price;
  if (quote.reference !== price.reference || quote.monthlyCents !== price.monthlyCents)
    throw new AppError(
      "The price has changed. Review the updated price.",
      409,
      "BILLING_QUOTE_CHANGED",
    );
  const result = await createCheckoutSession(
    { userId: grant.sub, organizationId: grant.org },
    tier,
    "monthly",
    grant.jti,
    grant.workspace,
    custom ? { resources: custom.quote.resources, quoteReference: price.reference } : undefined,
    undefined,
    undefined,
    "oblien-portal",
  );
  return { checkoutId: result.checkoutId };
}
