import type { Dictionary } from "@/i18n";
import { interpolate } from "@/components/i18n-provider";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import type { ApiPlan } from "./PricingCards";

/** Offer choices use the saved purchase, not today's tier name or price.
 * The provider still quotes and validates every change before payment. */
export function serverPlanChoices({ plans, currentOffer, interval, allocatedDiskGb = 0 }: {
  plans: ApiPlan[];
  currentOffer?: ApiPlan | null;
  interval: "monthly" | "annual";
  allocatedDiskGb?: number | null;
}) {
  const capacity = currentOffer ? planCapacity(currentOffer) : null;
  const price = currentOffer?.price[interval];
  const minimumDisk = allocatedDiskGb ?? 0;
  const available = plans.filter(plan => {
    const amount = plan.price[interval];
    const disk = plan.resourceLimits?.max_total_disk_gb;
    return plan.availableForPurchase !== false && amount != null && amount > 0 && (minimumDisk <= 0 || (disk != null && disk >= minimumDisk));
  });
  const matchesCurrent = (plan: ApiPlan) => {
    if (!currentOffer || currentOffer.configuration === "custom" || plan.id !== currentOffer.id || plan.price[interval] !== price) return false;
    if (plan.offerReference && currentOffer.offerReference && plan.offerReference !== currentOffer.offerReference) return false;
    if (interval === "annual" ? plan.annualCredits !== currentOffer.annualCredits : plan.monthlyCredits !== currentOffer.monthlyCredits) return false;
    const candidate = planCapacity(plan);
    return capacity && candidate
      ? candidate.cpu === capacity.cpu && candidate.memoryGb === capacity.memoryGb && candidate.diskGb === capacity.diskGb
      : !capacity && !candidate;
  };
  const current = available.find(matchesCurrent)?.id ?? null;
  const upgrades = available.filter(plan => {
    if (price == null || plan.price[interval]! <= price || matchesCurrent(plan)) return false;
    const next = planCapacity(plan);
    if (!capacity || !next) return !capacity && !next;
    return next.cpu >= capacity.cpu && next.memoryGb >= capacity.memoryGb && next.diskGb >= capacity.diskGb
      && (next.cpu > capacity.cpu || next.memoryGb > capacity.memoryGb || next.diskGb > capacity.diskGb);
  });
  return { available, upgrades, current, other: available.filter(plan => plan.id !== current && !upgrades.includes(plan)) };
}

/** Only explicit capacity can be advertised. Null provider limits are inherited. */
export function planCapacity(plan: ApiPlan) {
  const pool = plan.resourceLimits;
  if (!pool) return null;
  const { max_total_vcpus: cpu, max_total_ram_mb: ram, max_total_disk_gb: disk } = pool;
  if (cpu === null || ram === null || disk === null || ![cpu, ram, disk].every(Number.isFinite))
    return null;
  return { cpu, memoryGb: ram / 1024, diskGb: disk };
}

export function mailAccountProduct(data: ManagedMailSummary | null | undefined) {
  return data?.product ?? (data?.mailboxPlan === null ? "sending" : "mailboxes");
}

export function mailServiceLabel(
  product: ManagedMailSummary["product"],
  placement: NonNullable<ManagedMailSummary["service"]>["placement"] | undefined,
  copy: Dictionary["emails"]["cloudClient"],
) {
  if (product === "sending") return copy.apiTitle;
  if (placement === "dedicated" || product === "dedicated") return copy.dedicatedTitle;
  return placement === "standard" ? copy.sharedTitle : copy.mailboxesLabel;
}

export function mailPlanLabel(name: ManagedMailSummary["plan"] | undefined, included: string) {
  return name === "included"
    ? included
    : name
      ? name[0]!.toUpperCase() + name.slice(1)
      : "OpenShip Mail";
}

export function mailRateFacts(
  rate: number | undefined,
  copy: Dictionary["emails"]["cloudClient"],
  locale: string,
): [string, string][] {
  return rate == null ? [] : [[copy.planRate, interpolate(copy.minuteRate, { amount: rate.toLocaleString(locale) })]];
}

export function mailPlanFacts(
  limits: { recipients: number; recipientsPerMinute?: number; domains: number; mailboxes?: number | null; storageGB?: number },
  copy: Dictionary["emails"]["cloudClient"],
  locale: string,
) {
  const facts = [
    [copy.recipientsLabel, limits.recipients.toLocaleString(locale)],
    ...mailRateFacts(limits.recipientsPerMinute, copy, locale),
    [copy.domainsLabel, limits.domains.toLocaleString(locale)],
  ];
  if (limits.mailboxes != null) facts.push([copy.mailboxesLabel, limits.mailboxes.toLocaleString(locale)]);
  if (limits.storageGB != null) facts.push([copy.storageLabel, limits.storageGB.toLocaleString(locale) + " GB"]);
  return facts;
}
