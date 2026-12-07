import { randomUUID } from "node:crypto";
import { AppError, PRICING } from "@repo/core";
import { repos } from "@repo/db";
import { diagnostics } from "@repo/core/diagnostics";
import { runtimeTarget, env } from "../../config/env";
import { getOblienBillingApi } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import { ensureMailNamespace, sendingNamespace } from "./billing";
import { sendingEntitlement, type SendingOwner } from "./sending-owner";
import { reconcileSending } from "./sending";

type Pack = NonNullable<Awaited<ReturnType<typeof repos.managedMail.pack>>>;
const packLock = (id: string) => createProvisionLock("managed-mail:pack:" + id);
const fundingNamespace = (org: string) => sendingNamespace(org) + "-packs";

function receiptUrl(pack: Pack) {
  const url = new URL(pack.returnUrl);
  url.searchParams.set("mailPack", pack.id);
  return url.href;
}

async function openCheckout(pack: Pack) {
  // A zero-compute funding namespace keeps purchased credit receipts independent of VM and mail subscriptions.
  await ensureMailNamespace(pack.namespace);
  const session = await getOblienBillingApi().createCheckout({
    kind: "topup",
    namespace: pack.namespace,
    allowPromotionCodes: false,
    idempotencyKey: "mail-pack:" + pack.id,
    offer: {
      reference: "openship:mail:recipient-pack:v1:" + pack.recipients,
      name: "OpenShip Mail · " + pack.recipients.toLocaleString("en-US") + " extra recipients",
      description: "One-time sending allowance for the current UTC calendar month.",
      currency: "usd",
      unitAmount: pack.priceCents,
      credits: pack.priceCents,
    },
    successUrl: receiptUrl(pack),
    cancelUrl: pack.returnUrl,
    metadata: {
      product: "openship-mail-pack",
      organizationId: pack.organizationId,
      orderId: pack.id,
    },
  });
  if (pack.checkoutId && pack.checkoutId !== session.checkoutId)
    throw new AppError("Unexpected mail package checkout.", 502);
  if (!pack.checkoutId)
    await repos.managedMail.updatePack(pack.id, { checkoutId: session.checkoutId });
  return session;
}

export async function buyRecipientPack(
  owner: SendingOwner,
  thousands: number,
  requestId: string,
  displayServiceId?: string,
) {
  if (!env.BILLING_ENABLED) throw new AppError("Mail payments are unavailable.", 503);
  const pricing = PRICING.mail.recipientPacks;
  if (!pricing.thousands.includes(thousands))
    throw new AppError("Choose an available recipient package.", 400);
  if (!owner.enabled || !(await sendingEntitlement(owner)))
    throw new AppError("An active sending plan is required.", 409);
  const back = new URL("/emails", runtimeTarget.dashboard);
  back.searchParams.set("organizationId", owner.org);
  back.searchParams.set("tab", "sending");
  const returnService = owner.serviceId ?? displayServiceId;
  if (returnService) back.searchParams.set("serviceId", returnService);
  else back.searchParams.set("mailView", "sending");
  const purchase = await repos.managedMail.createPack({
    id: randomUUID(),
    organizationId: owner.org,
    serviceId: owner.serviceId,
    requestId,
    namespace: fundingNamespace(owner.org),
    returnUrl: back.href,
    recipients: thousands * 1000,
    priceCents: thousands * pricing.centsPerThousand,
  });
  if (purchase.serviceId !== (owner.serviceId ?? null) || purchase.recipients !== thousands * 1000)
    throw new AppError("This payment request belongs to another package.", 409);
  return packLock(purchase.id).run(async () => {
    const pack = (await repos.managedMail.pack(purchase.id))!;
    if (pack.checkoutId) {
      const state = await checkReceipt(pack, pack.checkoutId);
      if (state !== "open") return { url: receiptUrl(pack) };
    }
    return { url: (await openCheckout(pack)).url };
  });
}

async function checkReceipt(pack: Pack, checkoutId: string) {
  const { namespace, checkout } = await getOblienBillingApi().getCheckout(
    pack.namespace,
    checkoutId,
  );
  if (
    namespace !== fundingNamespace(pack.organizationId) ||
    checkout.id !== checkoutId ||
    checkout.kind !== "topup"
  )
    throw new AppError("The mail package receipt could not be verified.", 502);
  const paid =
    checkout.status === "complete" &&
    checkout.fulfilled &&
    checkout.paymentStatus === "paid" &&
    ["completed", "partially_refunded"].includes(checkout.fulfillmentStatus);
  const net = paid ? checkout.namespaceCreditsGranted : 0;
  if (
    !Number.isSafeInteger(net) ||
    net < 0 ||
    net > pack.priceCents ||
    (paid && checkout.fulfillmentStatus === "completed" && net !== pack.priceCents)
  )
    throw new AppError("The mail package receipt amount could not be verified.", 502);
  const granted = Math.floor((pack.recipients * net) / pack.priceCents);
  const now = new Date();
  const month = pack.month ?? (granted ? now.toISOString().slice(0, 7) : null);
  const expired =
    checkout.status === "expired" || (month !== null && month < now.toISOString().slice(0, 7));
  const nextCheck = expired
    ? null
    : new Date(+now + (checkout.status === "complete" && checkout.fulfilled ? 3600000 : 60000));
  const policyPending = pack.policyPending || granted !== pack.granted;
  await repos.managedMail.updatePack(pack.id, {
    granted,
    month,
    policyPending,
    nextCheck: policyPending ? new Date(+now + 60000) : nextCheck,
  });
  if (policyPending) {
    await reconcileSending(pack.organizationId);
    await repos.managedMail.updatePack(pack.id, { policyPending: false, nextCheck });
  }
  if (expired) return "expired";
  if (checkout.status === "open") return "open";
  if (paid) return "funded";
  if (["refunded", "disputed", "reversed"].includes(checkout.fulfillmentStatus)) return "reversed";
  return checkout.fulfillmentStatus === "failed" ? "failed" : "processing";
}

export async function recipientPackStatus(owner: SendingOwner, id: string) {
  return packLock(id).run(async () => {
    const pack = await repos.managedMail.pack(id);
    if (!pack || pack.organizationId !== owner.org || pack.serviceId !== (owner.serviceId ?? null))
      throw new AppError("Mail package not found.", 404);
    const state = pack.checkoutId ? await checkReceipt(pack, pack.checkoutId) : "open";
    const updated = (await repos.managedMail.pack(id))!;
    return { state, granted: state === "expired" ? 0 : updated.granted, month: updated.month };
  });
}

export async function reconcileRecipientPacks() {
  const due = await repos.managedMail.duePacks(new Date());
  for (const { id } of due) {
    try {
      await packLock(id).run(async () => {
        const pack = await repos.managedMail.pack(id);
        if (!pack?.nextCheck || +pack.nextCheck > Date.now()) return;
        // A failing provider or lost response must not starve later purchases.
        await repos.managedMail.updatePack(id, { nextCheck: new Date(Date.now() + 60000) });
        const checkoutId = pack.checkoutId ?? (await openCheckout(pack)).checkoutId;
        await checkReceipt(pack, checkoutId);
      });
    } catch (error) {
      diagnostics.warn("managed-mail", "Mail package receipt check will retry.", { id, error });
    }
  }
}
