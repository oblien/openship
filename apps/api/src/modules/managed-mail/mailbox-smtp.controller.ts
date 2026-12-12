import type { Context } from "hono";
import type { Static } from "@sinclair/typebox";
import type { MailboxSmtpPasswordInput } from "@repo/contracts";
import { isManagedMailId } from "@repo/contracts/managed-mail";
import { AppError } from "@repo/core";
import { mailboxSmtpPasswords, type MailboxSmtpAction } from "@repo/platform/engine/modules/managed-mail/mailbox-smtp";
import { customerEngine } from "@repo/platform/engine/modules/managed-mail/service";
import { checkPermissionOnResource } from "../../lib/permission";
import { getRequestContext } from "../../lib/request-context";
import { providerId } from "../mail/account-path";

export async function requireMailboxSmtpAdmin(c: Context) {
  const ctx = getRequestContext(c);
  if (ctx.principalKind || ctx.tokenScope) throw new AppError("Sign in to manage SMTP passwords.", 403);

  const id = c.req.param("serverId")!;
  // The mail server must belong to the same workspace that authorized billing:admin.
  if (!isManagedMailId(id) || !await checkPermissionOnResource(
    { ...ctx, scopeMode: "fixed" },
    { resourceType: "mail_server", resourceId: id, action: "admin" },
  )) throw new AppError("Hosted mail service not found.", 404);
}

async function managePassword(org: string, c: Context, action: MailboxSmtpAction) {
  const id = c.req.param("serverId")!;
  const engine = await customerEngine(org, id);
  return mailboxSmtpPasswords(org, id, engine, c.req.param("email")!, action);
}

export function listMailboxPasswords(org: string, c: Context) {
  return managePassword(org, c, { kind: "list" });
}

export async function createMailboxPassword(org: string, c: Context) {
  const { label } = await c.req.json<Static<typeof MailboxSmtpPasswordInput>>();
  return managePassword(org, c, { kind: "create", label });
}

export function revokeMailboxPassword(org: string, c: Context) {
  return managePassword(org, c, { kind: "revoke", id: providerId(c) });
}
