import { ApiError, getApiErrorCode, isAbortError, isNetworkError } from "@/lib/api/client";

// A gateway can replace the API response with its own diagnostic page.
// Keep actionable OpenShip errors, including eligibility and permission failures.
export function referralErrorHandler(fallback: string) {
  return (error: unknown): never => {
    const code = getApiErrorCode(error);
    const unconfirmed =
      error instanceof ApiError &&
      error.status >= 500 &&
      (!code || code === "AFFILIATE_PROVIDER_RESPONSE_INVALID");
    if (unconfirmed || isAbortError(error) || isNetworkError(error))
      throw new Error(fallback, { cause: error });
    throw error;
  };
}

export const referralMoney = (cents: number, locale?: string) =>
  new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(cents / 100);
export const referralDate = (value: string | null, locale?: string) =>
  value ? new Date(value).toLocaleDateString(locale, { dateStyle: "medium" }) : "—";
/** Parse two decimal places exactly, without binary rounding or scientific notation. */
function decimalHundredths(value: string): number | null {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}
export function payoutCents(value: string): number | null {
  const cents = decimalHundredths(value);
  return cents !== null && cents >= 100 && cents <= 100000000 ? cents : null;
}
export function discountBasisPoints(value: string): number | null {
  const bps = decimalHundredths(value);
  return bps !== null && bps >= 0 && bps <= 10000 ? bps : null;
}

/** Illustrative earnings use the provider's per-invoice rounding; checkout remains authoritative. */
export function referralEstimate(subtotal: number, commissionBps: number, discountBps: number) {
  const discount = Math.round((subtotal * discountBps) / 10000);
  return {
    paid: subtotal - discount,
    commission: Math.round((subtotal * commissionBps) / 10000) - discount,
  };
}
