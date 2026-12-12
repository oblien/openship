import { AppError, type ProviderBillingData, type ProviderCharge } from "@repo/core";
import {
  Breakdown,
  charge,
  failedAccess,
  nextPage,
  readCosts,
  type Period,
} from "../provider-billing";
import { azureResourceGroup, type AzureAccountOptions } from "./account";

export function azureBilling(options: AzureAccountOptions, subscriptionWide: boolean) {
  const group = azureResourceGroup(options);
  async function* rows(period: Period, detail: "total" | "usage" | "services") {
    const pages = new Set<string>();
    let next: string | undefined;
    do {
      const data = await group.queryCost(period.start, period.end, subscriptionWide, detail, next);
      if (!data && !next) return; // A first-page 204 means the period has no costs.
      const props = data?.properties;
      if (!props || !Array.isArray(props.columns) || !Array.isArray(props.rows))
        throw new AppError("Azure returned an incomplete cost report.", 502);
      const columns = props.columns.map((c) => c.name);
      const amount = columns.indexOf("PreTaxCost");
      const unit = columns.indexOf("Currency");
      if (amount < 0 || unit < 0)
        throw new AppError("Azure returned unrecognized billing columns.", 502);
      for (const row of props.rows) {
        yield {
          cost: charge(row[amount], row[unit]),
          date: row[columns.indexOf("UsageDate")],
          service: row[columns.indexOf("ServiceName")],
          quantity: row[columns.indexOf("UsageQuantity")],
          unit: row[columns.indexOf("UnitOfMeasure")],
        };
      }
      next = nextPage(pages, props.nextLink);
    } while (next);
  }

  async function breakdown(period: Period, mode: "usage" | "services") {
    const result = new Breakdown(period);
    for await (const row of rows(period, mode))
      result.add(row.date, row.service, row.cost, row.quantity, row.unit);
    return result;
  }

  return {
    scope: subscriptionWide ? group.subscriptionScope : group.account,
    async read(period: Period): Promise<ProviderBillingData> {
      const report = await readCosts(
        period,
        async () => {
          const charges: ProviderCharge[] = [];
          for await (const row of rows(period, "total")) charges.push(row.cost);
          return { charges };
        },
        async () => {
          try {
            return await breakdown(period, "usage");
          } catch (error) {
            // Some agreements support service costs but reject metered quantity columns.
            if (!(error instanceof AppError) || error.statusCode !== 400) throw error;
            return breakdown(period, "services");
          }
        },
      );
      if (!subscriptionWide) return report;
      const last = new Date(Date.parse(period.end) - 1).toISOString().slice(0, 10);
      const ids = new Set<string>();
      const pages = new Set<string>();
      let next: string | undefined;
      try {
        do {
          const page = await group.listBillingInvoices(period.start, last, next);
          if (!page) {
            if (next) throw new AppError("Azure returned an incomplete invoice report.", 502);
            return report;
          }
          for (const invoice of page.value) {
            const properties = invoice.properties;
            if (
              !invoice.name ||
              ids.has(invoice.name) ||
              properties?.subscriptionId?.toLowerCase() !== options.subscription.toLowerCase() ||
              !properties.invoiceDate
            )
              continue;
            const billed = properties.billedAmount;
            report.invoices.push({
              id: invoice.name,
              issued: new Date(properties.invoiceDate).toISOString(),
              total: charge(billed?.value, billed?.currency),
            });
            ids.add(invoice.name);
          }
          next = nextPage(pages, page.nextLink);
        } while (next);
        report.invoiceAccess = "available";
      } catch (error) {
        // diagnostics-ignore: Some accounts only support portal invoices. Return the classified access status.
        report.invoiceAccess =
          error instanceof AppError && error.statusCode === 400 ? "portal" : failedAccess(error);
        report.invoices = [];
      }
      return report;
    },
  };
}
