import type { Oblien } from "@repo/adapters";
import { AppError } from "@repo/core";

type VmSsh = ReturnType<Oblien["vm"]>["ssh"];

/** Keep the one-hour gateway ticket lifetime. The SDK defaults to a reusable
 * password without a deadline. Never rotate another session's password here. */
export async function temporarySshConnection(ssh: Pick<VmSsh, "connection">) {
  const ticket = await ssh.connection({ expires_in: 3600 });
  const expiresAt = ticket.expires_at;
  if (typeof expiresAt !== "string" || !(Date.parse(expiresAt) > Date.now()))
    throw new AppError(
      "The provider did not return a valid SSH connection",
      502,
      "MANAGED_CREDENTIAL_UNAVAILABLE",
    );
  return { ...ticket, expires_at: expiresAt };
}
