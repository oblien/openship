import type { Context } from "hono";
import { env } from "../env";

export function safeUrl(value: string) {
  try {
    const u = new URL(value);
    return (
      /^https?:\/\//.test(value) &&
      !/\p{C}/u.test(value) &&
      !u.username &&
      !u.password &&
      !value.includes("#") &&
      !/[\s\\]/.test(value) &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}

// The public URL can be HTTPS even when the trusted webmail edge terminates TLS.
export function webmailOrigin(value: string | undefined) {
  if (!value || !safeUrl(value)) return;
  const url = new URL(value);
  if (url.pathname === "/" && !url.search) return url;
}

export function mailIssuer(c: Context) {
  const host = new URL(c.req.url).host;
  for (const value of env.MAIL_PUBLIC_URL ? [env.MAIL_PUBLIC_URL] : env.TRUSTED_ORIGINS) {
    const url = webmailOrigin(value);
    if (url && url.host === host) return url.origin;
  }
}
