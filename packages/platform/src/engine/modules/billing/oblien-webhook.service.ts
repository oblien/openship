/**
 * Verify signed provider events, deduplicate stable delivery IDs, and refresh
 * the organization from Oblien's current entitlement. Events never grant credits
 * or suspend workspaces locally. Failed synchronization returns 503. The
 * periodic entitlement check also repairs missed workspace updates.
 * Actions events queue a receipt check in their separate prepaid ledger, without
 * changing the organization's application-server entitlement.
 */
import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { db, schema, repos, eq, type Database } from "@repo/db";
import { createAuditEventRepo, createAuditSettingsRepo } from "@repo/db/repos";
import { safeErrorMessage } from "@repo/core";

import { env, localDashboardUrl } from "@repo/platform/engine/config/env";
import { notification } from "@repo/platform/engine/lib/notification-dispatcher";
import { withCloudBillingLock } from "./billing-oblien-quota";
import {
  verifyOblienSignature,
  deriveOblienEventId,
  extractNamespace,
  type OblienEventEnvelope,
} from "./oblien-webhook-crypto";

import { OBLIEN_WEBHOOK_EVENTS } from "../../lib/oblien-webhook-config";
import { creditAlertNotification } from "./billing-credit-alert";
import { findBillingOwnerByNamespace } from "./billing-namespace-owner";
import { prepareCustomerBillingEmails } from "../customer-email/billing";
import { isCancellationEvent } from "../customer-email/cancellation";
import { getOblienBillingApi } from "../../lib/oblien-client";
import { isDedicatedMailNamespace } from "../managed-mail/dedicated-contract";

export interface BillingWebhookResponse { status: number; payload: Record<string, unknown> }

const ROUTED_EVENT_TYPES = new Set<string>(OBLIEN_WEBHOOK_EVENTS);

/* ───────── Persistence helpers ──────────────────────────────────────────── */

async function upsertWebhookEventProcessed(
  tx: Database,
  eventId: string,
  eventType: string,
): Promise<void> {
  await tx
    .insert(schema.oblienWebhookEvent)
    .values({
      oblienEventId: eventId,
      eventType,
      processedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.oblienWebhookEvent.oblienEventId,
      set: { processedAt: new Date() },
    });
}

/* ───────── Public Hono handler ──────────────────────────────────────────── */

async function recordCustomerBillingEvent(
  eventId: string,
  input: Parameters<typeof prepareCustomerBillingEmails>[0],
) {
  const enqueue = await prepareCustomerBillingEmails(input);
  if (!enqueue) return upsertWebhookEventProcessed(db, eventId, input.eventType);
  await db.transaction(async transaction => {
    const tx = transaction as unknown as Database;
    await enqueue(tx);
    await upsertWebhookEventProcessed(tx, eventId, input.eventType);
  });
}

/**
 * Hono handler for POST /api/billing/oblien-webhook.
 *
 * Mounted via `r.public(...)` so the user-auth middleware is bypassed —
 * authentication here is the HMAC signature, not a session token. Always
 * reads the raw body first (signature input), then parses the JSON itself;
 * never call `c.req.json()` before verification.
 */
export async function handleOblienWebhook(
  rawBody: string, signatureHeader?: string, deliveryId?: string,
): Promise<BillingWebhookResponse> {
  const sig = verifyOblienSignature(rawBody, signatureHeader, env.OBLIEN_WEBHOOK_SECRET);
  if (!sig.ok) return {
    status: sig.reason === "no_secret" ? 503 : 401,
    payload: { error: sig.reason === "no_secret" ? "Oblien webhook not configured" : "invalid signature" },
  };
  let payload: OblienEventEnvelope;
  try { payload = JSON.parse(rawBody); }
  catch { return { status: 400, payload: { error: "invalid json" } }; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { status: 400, payload: { error: "invalid json" } };
  const eventType = payload.event;
  if (typeof eventType !== "string" || !eventType) return { status: 400, payload: { error: "missing event" } };
  if (deliveryId && deliveryId.length > 256) return { status: 400, payload: { error: "invalid webhook id" } };
  // The body id is signed; a caller cannot change the unsigned header to replay
  // a current event under a new identity. Older usage events can lack a body id.
  if (payload.id !== undefined && (typeof payload.id !== "string" || !payload.id || payload.id.length > 256 || payload.id !== deliveryId)) {
    return { status: 400, payload: { error: "invalid webhook id" } };
  }
  const eventId = deriveOblienEventId(payload, deliveryId);
  const namespace = extractNamespace(payload);
  if (!ROUTED_EVENT_TYPES.has(eventType)) {
    await upsertWebhookEventProcessed(db, eventId, eventType);
    return { status: 200, payload: { received: true } };
  }
  if (!namespace) return { status: 400, payload: { error: "missing namespace" } };
  let orgId: string | undefined;
  try {
    if (/^openship-mail-[a-f0-9]{32}-packs$/.test(namespace)) {
      const checkoutId = payload.data?.checkoutId;
      if (typeof checkoutId === "string") await repos.managedMail.queuePackReceipt(namespace, checkoutId);
      await upsertWebhookEventProcessed(db, eventId, eventType);
      return { status: 200, payload: { received: true } };
    }
    const owner = await findBillingOwnerByNamespace(namespace);
    if (!owner) return { status: 200, payload: { received: true } };
    const organizationId = orgId = owner.organizationId;
    if (owner.kind === "mail") {
      let sendingSynced = false;
      let serviceId: string | undefined;
      const { reconcileMailChange } = await import("../managed-mail/plan-change");
      if (isDedicatedMailNamespace(namespace)) {
        const order = await repos.managedMail.orderByNamespace(namespace);
        if (order && order.organizationId === organizationId) {
          if (order.order && !order.order.reservedGrant) serviceId = order.id;
          const { provisionDedicatedOrder } = await import("../managed-mail/dedicated");
          if (order.change?.confirmationKey && !order.change.completed)
            sendingSynced = !!(await reconcileMailChange(organizationId, order.id));
          await provisionDedicatedOrder(organizationId, order.id);
        }
      }
      const account = await repos.managedMail.account(organizationId);
      if (account?.namespace === namespace && account.change?.confirmationKey && !account.change.completed)
        sendingSynced = !!(await reconcileMailChange(organizationId, "account"));
      if (account?.sendingEnabled && !sendingSynced) {
        const { reconcileSending } = await import("../managed-mail/sending");
        await reconcileSending(organizationId);
      }
      if (serviceId || account?.namespace === namespace) {
        const subscription = isCancellationEvent(eventType)
          ? (await getOblienBillingApi().getSubscription(namespace)).subscription
          : undefined;
        await recordCustomerBillingEvent(eventId, {
          organizationId, namespace, scope: "mail", serviceId, eventType, data: payload.data, subscription,
        });
      } else {
        await upsertWebhookEventProcessed(db, eventId, eventType);
      }
      return { status: 200, payload: { received: true } };
    }
    if (owner.kind === "management") {
      const { syncManagementBilling } = await import("./management.service");
      const { subscription } = await syncManagementBilling(organizationId);
      await recordCustomerBillingEvent(eventId, {
        organizationId, namespace, scope: "management", eventType, data: payload.data, subscription,
      });
      return { status: 200, payload: { received: true } };
    }
    if (owner.kind === "actions") {
      // Actions funding is independent of a customer's monthly server. Only
      // enqueue a fresh receipt check; event amounts never grant retail funds.
      if (["payment.succeeded", "entitlement.changed"].includes(eventType) &&
        (payload.data?.kind == null || payload.data.kind === "topup")) {
        const { queueActionsPaymentCheck } = await import("../actions/billing-application");
        const metadata = payload.data?.metadata;
        const purchaseId = metadata && typeof metadata === "object" && !Array.isArray(metadata)
          ? (metadata as Record<string, unknown>).orderId : undefined;
        await queueActionsPaymentCheck(organizationId, {
          eventId, eventType,
          checkoutId: typeof payload.data?.checkoutId === "string" ? payload.data.checkoutId : undefined,
          purchaseId: typeof purchaseId === "string" ? purchaseId : undefined,
        });
      } else {
        await upsertWebhookEventProcessed(db, eventId, eventType);
      }
      return { status: 200, payload: { received: true } };
    }
    await withCloudBillingLock(organizationId, async (sync) => {
      const [existing] = await db.select({ processedAt: schema.oblienWebhookEvent.processedAt })
        .from(schema.oblienWebhookEvent)
        .where(eq(schema.oblienWebhookEvent.oblienEventId, eventId)).limit(1);
      if (existing?.processedAt) {
        return;
      }
      // Every relevant notification refreshes provider truth. In particular,
      // old payment/suspension events cannot revert a newer paid entitlement.
      const { entitlement, tier, subscription } = await sync({ syncResourceLimits: false });
      if (entitlement.namespace !== namespace) throw new Error("Billing namespace changed during delivery");
      const alert = creditAlertNotification({ eventType, eventId, data: payload.data ?? {},
        timestamp: payload.timestamp, organizationId, workspaceId: owner.workspaceId ?? undefined, entitlement, dashboardUrl: localDashboardUrl });
      const enqueue = alert ? await notification.prepare(alert) : null;
      const enqueueEmail = await prepareCustomerBillingEmails({ organizationId, namespace, scope: "hosting",
        workspaceId: owner.workspaceId, eventType, data: payload.data, subscription });
      // No email is sent while holding this transaction. The receiver only ACKs
      // once notifications, the exhaustion activity, and its checkpoint commit together.
      await db.transaction(async transaction => {
        const tx = transaction as unknown as Database;
        if (enqueue) await enqueue(tx);
        if (enqueueEmail) await enqueueEmail(tx);
        if (alert?.eventType === "billing.credit_exhausted") {
          await createAuditEventRepo(tx, createAuditSettingsRepo(tx)).create({
            organizationId,
            actorUserId: null,
            eventType: alert.eventType,
            resourceType: "organization",
            resourceId: organizationId,
            source: "webhook",
            after: { planTierId: tier, oblienNamespace: namespace, sourceEventId: eventId },
          });
        }
        await upsertWebhookEventProcessed(tx, eventId, eventType);
      });
    }, owner.workspaceId);
    if (await repos.managementBilling.get(organizationId)) {
      const { syncManagementBilling } = await import("./management.service");
      await syncManagementBilling(organizationId);
    }
    if (owner.workspaceId) {
      const { reconcileWorkspaceSubscriptionChange } = await import("./billing-plan-change");
      await reconcileWorkspaceSubscriptionChange(organizationId, owner.workspaceId);
      const { requestPaidWorkspaceProvisioning } = await import("../cloud-workspaces/cloud-workspace.service");
      await requestPaidWorkspaceProvisioning(organizationId, owner.workspaceId);
    }
  } catch (error) {
    errorDiagnostics.warn("platform/engine/modules/billing/oblien-webhook.service", `[oblien-webhook] synchronization failed for ${orgId ? `org ${orgId}` : `namespace ${namespace}`}: ${safeErrorMessage(error)}`, error);
    return { status: 503, payload: { error: "Billing synchronization temporarily unavailable" } };
  }
  return { status: 200, payload: { received: true } };
}
