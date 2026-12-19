import { createHmac } from "node:crypto";
import { managedMailNamespacePattern } from "@repo/contracts/managed-mail";
import { AppError } from "@repo/core";
import type { Repositories } from "@repo/db/factory";
import { env, runtimeTarget } from "../../config/env";
import { getOblienClient } from "../../lib/oblien-client";
import { oblienWebhookUrl } from "../../lib/oblien-webhook-config";
import { sendingNamespace } from "./sending-policy";

export const marketingPauseEvent = "mail.marketing.paused";
const description = "OpenShip Mail marketing holds";
type Accounts = Pick<Repositories["managedMail"], "billingOwner">;

// A credential for one mail namespace cannot sign billing events or another
// workspace's notifications. Only the derived secret goes to the provider.
export function marketingSigningSecret(namespace: string) {
  if (!env.CLOUD_MODE || !managedMailNamespacePattern.test(namespace)) throw new AppError("Not found.", 404);
  if (!env.OBLIEN_WEBHOOK_SECRET) throw new AppError("Mail webhook signing is not configured.", 503);
  return createHmac("sha256", env.OBLIEN_WEBHOOK_SECRET).update("mail:marketing:v1:" + namespace).digest("hex");
}

export async function mailOrganization(accounts: Accounts, namespace: string) {
  const account = await accounts.billingOwner(namespace);
  if (!account || sendingNamespace(account.organizationId) !== namespace)
    throw new AppError("Unknown sending account.", 404);
  return account.organizationId;
}

/** Serialize the provider list/write pair across approval commands. Policy
 * updates have their own revision check, including renewals and pauses. */
export async function ensureMarketingWebhook(
  namespace: string, accounts: Accounts,
  lock: (key: string, work: () => Promise<void>) => Promise<void>,
) {
  const secret = marketingSigningSecret(namespace);
  await mailOrganization(accounts, namespace);
  await lock("mail:marketing:" + namespace, () => register(namespace, secret));
}

async function register(namespace: string, secret: string) {
  const billing = oblienWebhookUrl(env.OBLIEN_WEBHOOK_URL, runtimeTarget.api);
  // Preserve any reverse proxy prefix on the public API address.
  const url = new URL("../mail/marketing-webhook/" + namespace, billing).href;
  const client = getOblienClient();
  const { marketingLimit } = await client.mail.queue.get(namespace);
  if (marketingLimit.hold) throw new AppError("Resolve the provider marketing hold before enabling newsletters.", 409);
  const hooks = client.webhooks;
  const { webhooks } = await hooks.list({ namespace });
  // The marker stays the same when the Cloud API hostname changes.
  const matches = webhooks.filter(hook =>
    hook.namespace === namespace && (hook.description === description || hook.url === url));
  const [existing] = matches;
  if (matches.length > 1 || (existing && existing.description !== description))
    throw new AppError("Review conflicting marketing webhooks for this workspace before enabling newsletters.", 409);
  const events: (typeof marketingPauseEvent)[] = [marketingPauseEvent];
  const config = { namespace, url, secret, events };
  const result = existing
    ? await hooks.update(existing.id, { ...config, active: true })
    : await hooks.create({ ...config, description });
  const hook = result.webhook;
  if (!result.success || !hook?.active || hook.namespace !== namespace || hook.url !== url)
    throw new AppError("Could not confirm a signed marketing webhook for this workspace.", 502);
}
