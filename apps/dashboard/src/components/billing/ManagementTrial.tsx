import type { ManagementState } from "@repo/contracts";
import { interpolate, useI18n } from "@/components/i18n-provider";

type Trial = NonNullable<ManagementState["trial"]>;

export function ManagementTrialTitle({ trial }: { trial: Trial }) {
  const { t, locale } = useI18n();
  const copy = t.billing.managementPlans;
  if (trial.status === "eligible") return copy.trialOffer;
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(trial.endsAt));
  return interpolate(trial.status === "active" ? copy.trialEnds : copy.trialEnded, { date });
}
