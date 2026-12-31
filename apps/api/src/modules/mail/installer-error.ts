import type { Context } from "hono";
import { isSshDisconnectedError, SshCooldownError } from "@repo/adapters";
import { MAIL_DEDICATED_VM_HEADER, MAIL_INSTALLER_ERRORS, MAIL_SERVICE_HEADER } from "@repo/contracts/managed-mail";

export const mailWorkerError = { error: "The mail server could not complete this operation." };

/** Select the dedicated installer response format after normal route authorization.
 * Always send a code so a command's stderr cannot be mistaken for a lost connection. */
export function installerError(c: Context, error: unknown) {
  if (!c.req.header(MAIL_DEDICATED_VM_HEADER) || !c.req.header(MAIL_SERVICE_HEADER)) return;
  const code = isSshDisconnectedError(error) ? MAIL_INSTALLER_ERRORS.disconnected
    : error instanceof SshCooldownError ? MAIL_INSTALLER_ERRORS.cooldown
    : MAIL_INSTALLER_ERRORS.failed;
  return { ...mailWorkerError, code };
}
