import { z } from "zod";
import { managedMailNamespacePattern } from "@repo/contracts/managed-mail";
import { AppError } from "@repo/core";
import { db, eq, repos, schema, type Database } from "@repo/db";
import { createAuditEventRepo, createAuditSettingsRepo } from "@repo/db/repos";
import { getOblienClient } from "../../lib/oblien-client";
import { deriveOblienEventId, verifyOblienSignature } from "../billing/oblien-webhook-crypto";
import { mailOrganization, marketingPauseEvent, marketingSigningSecret } from "./marketing-subscription";

const pause = z.object({
  id: z.string().min(1).max(256),
  event: z.literal(marketingPauseEvent),
  data: z.object({
    namespace: z.string().regex(managedMailNamespacePattern),
    tenantId: z.string().min(1).max(128),
    reason: z.enum(["hard_bounce_rate", "complaint_rate", "operator"]),
  }),
});

export async function receiveMarketingPause(
  namespace: string, raw: string, signature?: string, deliveryId?: string,
) {
  if (!verifyOblienSignature(raw, signature, marketingSigningSecret(namespace)).ok)
    throw new AppError("Invalid webhook signature.", 401);
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new AppError("Invalid mail event.", 400); }
  const parsed = pause.safeParse(json);
  if (!parsed.success || parsed.data.id !== deliveryId || parsed.data.data.namespace !== namespace)
    throw new AppError("Invalid mail event.", 400);
  const eventId = deriveOblienEventId(parsed.data);
  const checkpoint = schema.oblienWebhookEvent;
  const [seen] = await db.select({ id: checkpoint.oblienEventId }).from(checkpoint)
    .where(eq(checkpoint.oblienEventId, eventId)).limit(1);
  if (seen) return;
  const organizationId = await mailOrganization(repos.managedMail, namespace);
  const tenant = await getOblienClient().mail.tenants.get(namespace);
  if (tenant.id !== parsed.data.data.tenantId) throw new AppError("Invalid mail tenant.", 400);

  // Record the transition once. Never replay a stale hold into the policy or
  // pause the tenant. The dashboard reads the live hold from the queue.
  await db.transaction(async transaction => {
    const tx = transaction as unknown as Database;
    const [recorded] = await tx.insert(checkpoint)
      .values({ oblienEventId: eventId, eventType: marketingPauseEvent, processedAt: new Date() })
      .onConflictDoNothing().returning();
    if (!recorded) return;
    await createAuditEventRepo(tx, createAuditSettingsRepo(tx)).create({
      organizationId, actorUserId: null, eventType: marketingPauseEvent, resourceType: "organization",
      resourceId: organizationId, source: "webhook",
      after: { reason: parsed.data.data.reason, sourceEventId: eventId },
    });
  });
}
