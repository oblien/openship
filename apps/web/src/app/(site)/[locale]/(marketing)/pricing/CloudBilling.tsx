"use client";

import { useState, type ReactNode } from "react";
import { useCopy } from "@/i18n/use-copy";

type Interval = "monthly" | "annual";

function IntervalPicker({ interval, setInterval, annualBadge }: {
  interval: Interval;
  setInterval: (value: Interval) => void;
  annualBadge: string | null;
}) {
  const copy = useCopy();
  return (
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
  );
}

export function ManageBilling({ heading, monthly, annual, annualBadge }: {
  heading: ReactNode;
  monthly: ReactNode;
  annual: ReactNode;
  annualBadge: string | null;
}) {
  const [interval, setInterval] = useState<Interval>("monthly");
  const annualSelected = Boolean(annual) && interval === "annual";
  return (
    <>
      <header className="pp-section-heading">
        {heading}
        {annual && (
          <IntervalPicker interval={interval} setInterval={setInterval} annualBadge={annualBadge} />
        )}
      </header>
      <div className="pp-manage-purchase">
        <div hidden={annualSelected}>{monthly}</div>
        {annual && <div hidden={!annualSelected}>{annual}</div>}
      </div>
    </>
  );
}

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

  const [interval, setInterval] = useState<Interval>("monthly");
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
              {copy("Share CPU, RAM and storage across projects. Renew at the same price every month or year.")}
            </p>
          </div>
          {annual && (
            <IntervalPicker interval={interval} setInterval={setInterval} annualBadge={annualBadge} />
          )}
        </div>
        <div hidden={annualSelected}>{monthly.plans}</div>
        {annual && <div hidden={!annualSelected}>{annual.plans}</div>}
        {children}
        <div className="pp-plan-tools">
          {selected.details}
          {faq}
        </div>
      </div>
    </section>
  );
}
