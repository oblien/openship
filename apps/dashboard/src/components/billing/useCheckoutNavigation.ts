"use client";

import { reportCaughtError } from "@repo/core/diagnostics";
import { useI18n } from "@/components/i18n-provider";
import { navigateToCheckout } from "@/lib/checkout-navigation";

/** Navigate only after the scoped mutation accepts the response for this workspace. */
export function useCheckoutNavigation(setError: (message: string) => void) {
  const { t } = useI18n();
  return (url: string, preserveForm = false) => {
    try {
      return navigateToCheckout(url, preserveForm);
    } catch {
      // A browser error can include the private checkout URL.
      reportCaughtError(new Error("Unable to open checkout"), "dashboard/billing/checkout");
      setError(t.billing.checkoutUnavailable.checkoutTitle);
    }
  };
}
