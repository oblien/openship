import type { ReactNode } from "react";
import type { ServiceRenewalGrace } from "@repo/contracts";
import { interpolate, useI18n } from "@/components/i18n-provider";

export function ServiceRenewalNotice({ grace, children }: {
  grace: ServiceRenewalGrace;
  children?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const copy = t.billing.serviceRenewal;
  const retrying = grace.phase === "retrying";
  const date = new Date(grace.deadline).toLocaleString(locale, {
    dateStyle: "medium", timeStyle: "short",
  });
  return (
    <section role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 p-4 text-sm">
      <div>
        <p className="font-medium">{copy[grace.phase]}</p>
        <p className="mt-1 text-muted-foreground">
          {interpolate(retrying ? copy.retryingHint : copy.processingHint, { date })}
        </p>
      </div>
      {retrying && children}
    </section>
  );
}
