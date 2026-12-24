import { env } from "../env";
import type { MailboxIdentity } from "./identity";
import { isPinnedImapHost, mailHostingPlacement } from "./sending-settings";

export function mailboxAssistantPermitted(mailbox: MailboxIdentity, placement = mailHostingPlacement()) {
  return placement === "standalone" ||
    (placement === "dedicated" && isPinnedImapHost(mailbox.imapHost, mailbox.imapPort));
}

export function usesEmbeddedAssistant(placement = mailHostingPlacement()) {
  return placement === "dedicated" || (placement === "standalone" && env.MAIL_LOCAL_ASSISTANT);
}
