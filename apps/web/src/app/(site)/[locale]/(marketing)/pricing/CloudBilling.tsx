"use client";

import { useState, type ReactNode } from "react";
import { useCopy } from "@/i18n/use-copy";

type BillingView = {
  plans: ReactNode;
  details: ReactNode;
};

export function CloudBilling({
  monthly,
  annual,
  annualBadge,
  faq,
  children,
}: {
  monthly: BillingView;
  annual?: BillingView;
  /** Finished "Save N%" text for the Yearly button, or null for no badge. */
  annualBadge: string | null;
  faq?: ReactNode;
  children: ReactNode;
}) {
  const copy = useCopy();

  const [interval, setInterval] = useState<"monthly" | "annual">("monthly");
  const annualSelected = Boolean(annual) && interval === "annual";
  const selected = annualSelected && annual ? annual : monthly;
  return (
    <section
      id="plans"
      className="pp-plans-section"
      aria-label={copy("Plans and hosting options")}
    >
      <div className="site-container">
        <div className="pp-section-heading">
          <div>
            <h2 className="pp-offering-title">{copy("Compute plans")}</h2>
            <p>
              {copy("Share CPU, RAM and storage across projects. Your plan renews at the same rate.")}
            </p>
          </div>
          {annual && (
            <div
              className="pp-billing-interval"
              role="group"
              aria-label={copy("Billing interval")}
            >
              {(["monthly", "annual"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={interval === value}
                  onClick={() => setInterval(value)}
                >
                  {value === "monthly" ? copy("Monthly") : copy("Yearly")}
                  {value === "annual" && annualBadge && <span>{annualBadge}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <div hidden={annualSelected}>{monthly.plans}</div>
        {annual && <div hidden={!annualSelected}>{annual.plans}</div>}
        {children}
        {selected.details}
        {faq}
      </div>
    </section>
  );
}
