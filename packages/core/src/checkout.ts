/** The service owns the destination. Embedded checkout can only return focus. */
export const CHECKOUT_RETURN_MODES = ["service", "tab", "desktop"] as const;
export type CheckoutReturnMode = (typeof CHECKOUT_RETURN_MODES)[number];

/** Only the provider's hosted payment pages may receive checkout navigation. */
export function hostedCheckoutUrl(value: string): string | undefined {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return;
  if (url.hostname === "checkout.stripe.com") return url.href;
  if (
    url.hostname === "api.oblien.com" &&
    url.pathname === "/billing/pay" &&
    !url.search &&
    /^#[A-Za-z0-9_-]{43}$/.test(url.hash)
  ) return url.href;
}
