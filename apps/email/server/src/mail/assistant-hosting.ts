import { env } from "../env";
import type { MailboxIdentity } from "./identity";
import { mailHostingPlacement } from "./sending-settings";

export function mailboxAssistantPermitted(mailbox: MailboxIdentity, placement = mailHostingPlacement()) {
  return placement === "standalone" || (placement === "dedicated" &&
    mailbox.imapHost.toLowerCase() === env.DEFAULT_IMAP_HOST?.toLowerCase() &&
    mailbox.imapPort === env.DEFAULT_IMAP_PORT);
}

export function usesEmbeddedAssistant(placement = mailHostingPlacement()) {
  return placement === "dedicated" || (placement === "standalone" && env.MAIL_LOCAL_ASSISTANT);
}
