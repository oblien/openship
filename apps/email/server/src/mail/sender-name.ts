import type { MailboxCredentials } from "./identity";

export function cleanDisplayName(name?: string | null) {
  return name?.replace(/[<>\p{Cc}\u2028\u2029]/gu, "").trim() ?? "";
}

export function defaultMailboxSenderName(mailbox: Pick<MailboxCredentials, "email" | "name">) {
  const name = cleanDisplayName(mailbox.name);
  if (name) return name;
  switch (mailbox.email.toLowerCase()) {
    case "support@openship.io": return "OpenShip Support";
    case "noreply@openship.io": return "OpenShip";
    default: return "";
  }
}
