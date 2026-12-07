import { z } from "zod";
import { diagnostics } from "@repo/core/diagnostics";
import { repos, type Database } from "@repo/db";
import {
  createCloudCustomerEmailRepo,
  type CustomerPaymentEmail,
  type CustomerCancellationEmail,
} from "@repo/db/repos";
import type { OblienSubscription } from "../../lib/oblien-billing-api";
import { customerEmailId } from "./service";
import { isCancellationEvent, subscriptionCancellation } from "./cancellation";

const ownershipSchema = z.object({
  namespace: z.string().optional(),
  metadata: z
    .object({
      openship_organization: z.string().optional(),
      openship_namespace: z.string().optional(),
      openship_product: z.string().optional(),
      openship_mail_product: z.string().optional(),
      openship_mail_service: z.string().optional(),
    })
    .optional(),
});
const paid = ownershipSchema.extend({
  paymentId: z.string().min(1).max(256),
  kind: z.enum(["subscription", "topup", "plan_change"]),
  amount: z.object({
    unitAmount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    currency: z.literal("usd"),
  }),
  offer: z.object({ billingMode: z.string().optional() }).optional(),
});

/** Called only after raw-body HMAC verification, persisted namespace ownership
 * resolution and provider entitlement synchronization. Never accepts a redirect. */
export async function prepareCustomerBillingEmails(input: {
  organizationId: string;
  namespace: string;
  scope: CustomerPaymentEmail["scope"];
  workspaceId?: string | null;
  serviceId?: string;
  eventType: string;
  data: unknown;
  subscription?: OblienSubscription;
}) {
  const cancellation = isCancellationEvent(input.eventType)
    ? subscriptionCancellation(input.subscription ?? null)
    : null;
  if (!cancellation && !["payment.succeeded", "subscription.renewed"].includes(input.eventType))
    return null;
  const parsed = paid.safeParse(input.data);
  if (!cancellation && !parsed.success) return null;
  const payment = parsed.success ? parsed.data : null;
  if (input.scope === "mail" && payment?.kind === "topup") return null;
  const ownership = ownershipSchema.parse(input.data ?? {});
  const metadata = ownership.metadata;
  if (
    (ownership.namespace && ownership.namespace !== input.namespace) ||
    (metadata?.openship_organization && metadata.openship_organization !== input.organizationId) ||
    (metadata?.openship_namespace && metadata.openship_namespace !== input.namespace) ||
    (input.scope === "mail" &&
      metadata?.openship_mail_service &&
      metadata.openship_mail_service !== input.serviceId)
  )
    throw new Error("Billing email ownership mismatch");
  if (
    input.scope === "mail" &&
    metadata?.openship_product &&
    metadata.openship_product !== (input.serviceId ? "dedicated_mail" : "mail")
  )
    return null;
  const members = await repos.member.listByOrganization(input.organizationId);
  const owner = members.find((member) => member.role.split(",").includes("owner"));
  if (!owner) {
    diagnostics.warn(
      "platform/engine/modules/customer-email",
      "Billing email has no billing owner; billing processing continues.",
    );
    return null;
  }
  const workspace = input.workspaceId
    ? await repos.cloudWorkspace.findByIdInOrganization(input.workspaceId, input.organizationId)
    : null;
  let productName = `OpenShip Cloud${workspace?.name ? ` — ${workspace.name}` : ""}`;
  if (input.scope === "management") productName = "OpenShip managed service";
  if (input.scope === "mail") {
    productName = input.serviceId ? "OpenShip Dedicated Mail" : "OpenShip Mail";
    if (metadata?.openship_mail_product === "sending" && !input.serviceId)
      productName = "OpenShip Mail Sending API";
  }
  const scope = {
    scope: input.scope,
    namespace: input.namespace,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.serviceId ? { serviceId: input.serviceId } : {}),
    productName,
  };
  if (cancellation) {
    const payload: CustomerCancellationEmail = { ...scope, ...cancellation };
    return async (tx: Database) =>
      createCloudCustomerEmailRepo(tx).enqueue({
        id: customerEmailId(`cancellation:${input.namespace}:${cancellation.canceledAt}`),
        kind: "cancellation",
        userId: owner.userId,
        organizationId: input.organizationId,
        cancellation: payload,
      });
  }
  if (!payment) return null;
  const payload: CustomerPaymentEmail = {
    ...scope,
    paymentId: payment.paymentId,
    amountCents: payment.amount.unitAmount,
    currency: payment.amount.currency,
  };
  return async (tx: Database) => {
    const repo = createCloudCustomerEmailRepo(tx);
    const identity = {
      userId: owner.userId,
      organizationId: input.organizationId,
      payment: payload,
    };
    await repo.enqueue({
      ...identity,
      kind: "invoice",
      id: customerEmailId(`invoice:${input.namespace}:${payment.paymentId}`),
    });
    if (
      input.eventType === "payment.succeeded" &&
      (payment.kind === "subscription" ||
        (input.scope === "management" &&
          payment.kind === "topup" &&
          payment.offer?.billingMode === "service"))
    )
      await repo.enqueue({
        ...identity,
        kind: "purchase",
        id: customerEmailId(`purchase:${input.namespace}`),
      });
  };
}
