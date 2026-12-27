import { AppError } from "@repo/core";

export const PLATFORM_LOCAL_PART = "openship";
const LOCAL_PART_RE = /^[a-z0-9._+-]{1,64}$/;

/** One domain contract for API input and names recovered from a mail database. */
export const MAIL_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/i;

export function validateMailDomain(domain: string): void {
  const normalized = domain.trim().toLowerCase();
  if (!MAIL_DOMAIN_RE.test(normalized) || normalized.length > 255)
    throw new AppError(`Invalid domain: ${domain}`, 400);
}

/** vmail stores mailbox and forwarding addresses as lowercase lookup keys. */
export function normalizeEmail(email: string): string {
  const address = email.trim().toLowerCase();
  const at = address.indexOf("@");
  const domain = address.slice(at + 1);
  if (at < 1 || address.length > 255 || !LOCAL_PART_RE.test(address.slice(0, at)) ||
      !MAIL_DOMAIN_RE.test(domain) || !/\.[a-z]{2,}$/.test(domain))
    throw new AppError(`Invalid email: ${email}`, 400);
  return address;
}

export function validateLocalPart(local: string): void {
  if (!LOCAL_PART_RE.test(local))
    throw new AppError(`Invalid local-part: ${local}`, 400);
}
