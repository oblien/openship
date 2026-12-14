import {
  AppError,
  BillingTotals,
  type ProviderCharge,
  type ProviderBillingData,
  providerBillingPeriod,
} from "@repo/core";

export type Period = NonNullable<ReturnType<typeof providerBillingPeriod>>;
const decimal = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i;
function validNumber(value: unknown): value is string | number {
  return (
    (typeof value === "number" || typeof value === "string") &&
    String(value).length <= 128 &&
    decimal.test(String(value)) &&
    Number.isFinite(Number(value))
  );
}

export function charge(value: unknown, unit: unknown): ProviderCharge {
  if (typeof unit !== "string" || !/^[A-Z]{3}$/.test(unit) || !validNumber(value))
    throw new AppError("The provider returned an invalid billing amount.", 502);
  return { amount: String(value), currency: unit };
}

export class Breakdown {
  private services = new BillingTotals();
  private daily = new BillingTotals();
  private usage = new BillingTotals();
  constructor(private period: Period) {}

  add(
    day: unknown,
    service: unknown,
    cost: ProviderCharge,
    quantity: unknown,
    unit: unknown,
    usageType?: string,
  ) {
    const date = String(day).replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      date < this.period.start ||
      date >= this.period.end ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      throw new AppError("The provider returned an invalid billing date.", 502);
    this.daily.add(date, cost.currency, cost.amount);
    if (typeof service !== "string" || !service.trim()) return;
    this.services.add(service, cost.currency, cost.amount);
    // AWS returns N/A when a usage group has no common unit.
    if (
      typeof unit !== "string" ||
      !unit.trim() ||
      /^(N\/?A|mixed)$/i.test(unit.trim()) ||
      !validNumber(quantity)
    )
      return;
    this.usage.add(usageType ? service + " · " + usageType : service, unit, quantity);
  }

  result(): Pick<ProviderBillingData, "services" | "daily" | "usage" | "usageAccess"> {
    const services = this.services
      .values()
      .map(({ name, value, unit }) => ({ name, amount: charge(value, unit) }));
    const daily = this.daily
      .values()
      .map(({ name, value, unit }) => ({ date: name, amount: charge(value, unit) }));
    const quantities = this.usage.values();
    const usage = quantities.filter(({ value }) => value !== "0");
    return {
      usageAccess: quantities.length ? "available" : "portal",
      ...(services.length && { services }),
      ...(daily.length && { daily: daily.sort((a, b) => a.date.localeCompare(b.date)) }),
      ...(usage.length && { usage }),
    };
  }
}

export function nextPage(seen: Set<string>, token?: string) {
  if (!token) return;
  if (typeof token !== "string" || seen.has(token) || seen.size >= 20)
    throw new AppError("The provider returned an incomplete billing report.", 502);
  seen.add(token);
  return token;
}

export function failedAccess(error: unknown) {
  const denied =
    (error instanceof AppError && [401, 403].includes(error.statusCode)) ||
    (error instanceof Error &&
      ["AccessDenied", "AccessDeniedException", "UnauthorizedException"].includes(error.name));
  return denied ? "permission" : "unavailable";
}

export async function readCosts(
  period: Period,
  monthly: () => Promise<{ charges: ProviderCharge[]; estimated?: boolean }>,
  breakdown: () => Promise<Breakdown>,
): Promise<ProviderBillingData> {
  const report: ProviderBillingData = {
    charges: [],
    provisional: period.current,
    invoices: [],
    invoiceAccess: "portal",
  };
  try {
    const { charges, estimated } = await monthly();
    report.charges = charges;
    report.provisional ||= !!estimated;
    report.costAccess = "available";
    report.usageAccess = "available";
  } catch (error) {
    // diagnostics-ignore: Return cost and usage permissions without logging the billing response.
    report.costAccess = failedAccess(error);
    report.usageAccess = report.costAccess;
    return report;
  }
  if (report.charges.length) {
    try {
      return { ...report, ...(await breakdown()).result() };
    } catch (error) {
      // diagnostics-ignore: A denied breakdown must not discard the visible monthly total.
      report.usageAccess = failedAccess(error);
    }
  }
  return report;
}
