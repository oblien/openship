import { createHmac } from "node:crypto";
import { isManagedMailId } from "@repo/contracts/managed-mail";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";

interface Registration {
  id?: string;
  purpose?: string | null;
  name?: string | null;
  sshUser?: string | null;
  sshHost?: string | null;
  sshPort?: number | null;
  sshHostKey?: string | null;
  sshAuthMethod?: string | null;
  sshTransport?: string | null;
  sshJumpHost?: string | null;
  sshArgs?: string | null;
  sshKeyPath?: string | null;
  isLocal?: boolean | null;
  workspaceId?: string | null;
}

/** Written only after a successful pinned provider SSH login. It carries no credentials. */
export function dedicatedMailInstallerBinding(ctx: ExecutionContext, server: Registration): string | undefined {
  const issuer = env.OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID;
  if (env.CLOUD_MODE || !issuer || ctx.principalKind !== "pat" || ctx.tokenScope?.tokenId !== issuer ||
      ctx.sessionId !== "pat:" + issuer || ctx.credential?.readOnly || ctx.credential?.organizationId !== ctx.organizationId)
    return;
  if (!server.id || server.isLocal || server.workspaceId || (server.purpose && server.purpose !== "deployment") || !server.name || !isManagedMailId(server.name) || !server.sshUser ||
      !server.sshHost || !server.sshPort || !server.sshHostKey?.startsWith("SHA256:") || server.sshAuthMethod !== "password" ||
      server.sshTransport !== "direct" || server.sshJumpHost || server.sshArgs || server.sshKeyPath)
    return;
  return createHmac("sha256", env.BETTER_AUTH_SECRET).update(JSON.stringify([
    "openship/dedicated-mail-installer/v1", server.id, ctx.organizationId, issuer, server.name, server.sshUser, server.sshHost, server.sshPort, server.sshHostKey,
  ])).digest("hex");
}
