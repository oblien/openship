import { hostedCheckoutUrl, type CheckoutReturnMode } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";

/** Keep the initiating form and all of its private state in its own window. */
export function preservedCheckoutMode(): CheckoutReturnMode {
  return window.desktop?.isDesktop ? "desktop" : "tab";
}

/** Check the provider URL again before exposing a navigation or fallback link. */
export function navigateToCheckout(value: string, preserveProject: boolean) {
  const url = hostedCheckoutUrl(value);
  if (!url) throw new Error("Invalid checkout URL");
  if (preserveProject) {
    try { window.open(url, "_blank", "noopener,noreferrer"); }
    catch {
      // Browser errors can embed the payment URL. Report no hosted-session data.
      reportCaughtError(new Error("Browser refused to open hosted checkout"), "dashboard/lib/checkout-navigation");
      // Keep the validated manual action available when popups are refused.
    }
  } else window.location.assign(url);
  return url;
}
