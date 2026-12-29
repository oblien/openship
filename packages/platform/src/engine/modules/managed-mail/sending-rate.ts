import { createHash } from "node:crypto";
import { OperationError } from "@repo/contracts";
import { cacheStore } from "../../lib/cache-store";
import type { SendingOwner } from "./sending-owner";

type Admission = { at: number; count: number; fingerprint: string };
const windowMs = 60_000;

/**
 * Called under sendingLock(org), including across Cloud replicas. One window per
 * funded allowance, shared by all its domains, keys, campaigns and mailboxes.
 * Count distinct admissions, including uncertain provider outcomes. Only an
 * exact retry can reuse a slot. No addresses or message content enter Redis.
 */
export async function admitPlanSend(
  owner: SendingOwner, limit: number, count: number, requestId: string, payloadHash: string,
) {
  const store = await cacheStore<Admission[]>("managed-mail:rate");
  const key = JSON.stringify([owner.org, owner.serviceId ?? null]);
  const fingerprint = createHash("sha256").update(requestId).update(payloadHash).digest("base64url");
  const now = Date.now();
  const recent = (await store.get(key) ?? []).filter(entry => entry.at > now - windowMs);
  if (recent.some(entry => entry.fingerprint === fingerprint)) return;

  // Walk newest first. The first entry that no longer fits must expire
  // (along with all older entries) before the entire envelope can go out.
  let remaining = limit - count;
  if (remaining < 0) throw new OperationError("Too many recipients for this mail plan.", 400, "MAIL_RECIPIENT_LIMIT");
  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i]!;
    remaining -= entry.count;
    if (remaining < 0) {
      const retryAfterSeconds = Math.ceil((entry.at + windowMs - now) / 1000);
      throw new OperationError("This mail plan reached its per-minute recipient limit. Retry with the same idempotency key.",
        429, "mail_throttled", { retryAfterSeconds });
    }
  }
  recent.push({ at: now, count, fingerprint });
  await store.set(key, recent, windowMs / 1000);
}
