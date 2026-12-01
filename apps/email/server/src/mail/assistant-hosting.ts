import { statSync } from "node:fs";
import { env } from "../env";
import type { MailboxIdentity } from "./identity";
import { mailHostingPlacement } from "./sending-settings";

export function mailboxAssistantPermitted(mailbox: MailboxIdentity, placement = mailHostingPlacement()) {
  return placement === "standalone" || (placement === "dedicated" &&
    mailbox.imapHost.toLowerCase() === env.DEFAULT_IMAP_HOST?.toLowerCase() &&
    mailbox.imapPort === env.DEFAULT_IMAP_PORT);
}

export function dedicatedAssistantSocket() {
  const path = env.MAIL_MINDWIRE_DOCKER_SOCKET ?? "/run/openship-mail-assistants/docker.sock";
  return statSync(path, { throwIfNoEntry: false })?.isSocket() ? path : undefined;
}
