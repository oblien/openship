export const estimatedMonthlyHours = 30 * 24;

export function monthlyCost(hourlyRate: number) {
  return estimatedMonthlyHours * hourlyRate;
}

export function computePriceFormats(locale: string) {
  const currency = { style: "currency", currency: "USD" } as const;
  return {
    hourly: new Intl.NumberFormat(locale, { ...currency, maximumFractionDigits: 6 }),
    monthly: new Intl.NumberFormat(locale, currency),
  };
}
