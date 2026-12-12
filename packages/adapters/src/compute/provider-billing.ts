import { CostExplorerClient, GetCostAndUsageCommand } from "@aws-sdk/client-cost-explorer";
import { InvoicingClient, ListInvoiceSummariesCommand } from "@aws-sdk/client-invoicing";
import {
  AppError,
  BillingTotals,
  type ProviderCharge,
  type ProviderBillingData,
  providerBillingPeriod,
} from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "./aws-account";
import { azureResourceGroup, type AzureAccountOptions } from "./azure-account";

type Period = NonNullable<ReturnType<typeof providerBillingPeriod>>;
const decimal = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i;
function validNumber(value: unknown): value is string | number {
  return (
    (typeof value === "number" || typeof value === "string") &&
    String(value).length <= 128 &&
    decimal.test(String(value)) &&
    Number.isFinite(Number(value))
  );
}

function charge(value: unknown, unit: unknown): ProviderCharge {
  if (typeof unit !== "string" || !/^[A-Z]{3}$/.test(unit) || !validNumber(value))
    throw new AppError("The provider returned an invalid billing amount.", 502);
  return { amount: String(value), currency: unit };
}

class Breakdown {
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

function nextPage(seen: Set<string>, token?: string) {
  if (!token) return;
  if (typeof token !== "string" || seen.has(token) || seen.size >= 20)
    throw new AppError("The provider returned an incomplete billing report.", 502);
  seen.add(token);
  return token;
}

function failedAccess(error: unknown) {
  const denied =
    (error instanceof AppError && [401, 403].includes(error.statusCode)) ||
    (error instanceof Error &&
      ["AccessDenied", "AccessDeniedException", "UnauthorizedException"].includes(error.name));
  return denied ? "permission" : "unavailable";
}

async function readCosts(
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

async function* awsCosts(
  client: CostExplorerClient,
  period: Period,
  account: string,
  detailed: boolean,
) {
  const pages = new Set<string>();
  let token: string | undefined;
  do {
    const result = await client.send(
      new GetCostAndUsageCommand({
        TimePeriod: { Start: period.start, End: period.end },
        Filter: { Dimensions: { Key: "LINKED_ACCOUNT", Values: [account] } },
        Granularity: detailed ? "DAILY" : "MONTHLY",
        Metrics: detailed ? ["UnblendedCost", "UsageQuantity"] : ["UnblendedCost"],
        GroupBy: detailed
          ? [
              { Type: "DIMENSION", Key: "SERVICE" },
              { Type: "DIMENSION", Key: "USAGE_TYPE" },
            ]
          : undefined,
        NextPageToken: token,
      }),
    );
    if (!Array.isArray(result.ResultsByTime))
      throw new AppError("AWS returned an incomplete cost report.", 502);
    yield* result.ResultsByTime;
    token = nextPage(pages, result.NextPageToken);
  } while (token);
}

export function awsBilling(options: AwsAccountOptions) {
  const { config, account } = awsAccountAccess(options);
  return {
    scope: account,
    async read(period: Period): Promise<ProviderBillingData> {
      const cost = new CostExplorerClient({ ...config, region: "us-east-1" });
      const invoices = new InvoicingClient({ ...config, region: "us-east-1" });
      try {
        const report = await readCosts(
          period,
          async () => {
            const charges: ProviderCharge[] = [];
            let estimated = false;
            for await (const row of awsCosts(cost, period, account, false)) {
              if (charges.length) throw new AppError("AWS returned multiple monthly totals.", 502);
              const total = row.Total?.UnblendedCost;
              charges.push(charge(total?.Amount, total?.Unit));
              estimated = !!row.Estimated;
            }
            return { charges, estimated };
          },
          async () => {
            const breakdown = new Breakdown(period);
            for await (const row of awsCosts(cost, period, account, true)) {
              for (const item of row.Groups ?? []) {
                const amount = item.Metrics?.UnblendedCost;
                const usage = item.Metrics?.UsageQuantity;
                const [service, usageType] = item.Keys ?? [];
                breakdown.add(
                  row.TimePeriod?.Start,
                  service,
                  charge(amount?.Amount, amount?.Unit),
                  usageType ? usage?.Amount : undefined,
                  usage?.Unit,
                  usageType,
                );
              }
            }
            return breakdown;
          },
        );
        const ids = new Set<string>();
        const tokens = new Set<string>();
        let token: string | undefined;
        try {
          do {
            const page = await invoices.send(
              new ListInvoiceSummariesCommand({
                Selector: { ResourceType: "ACCOUNT_ID", Value: account },
                Filter: {
                  BillingPeriod: {
                    Year: Number(period.start.slice(0, 4)),
                    Month: Number(period.start.slice(5, 7)),
                  },
                },
                MaxResults: 100,
                NextToken: token,
              }),
            );
            for (const item of page.InvoiceSummaries ?? []) {
              // Consolidated payer invoices may include other linked accounts. Import only
              // documents whose receiver and complete set of bill sources match this connection.
              if (
                item.AccountId !== account ||
                item.BillSourceAccountsTotalCount !== 1 ||
                item.BillSourceAccounts?.length !== 1 ||
                item.BillSourceAccounts[0] !== account ||
                !item.InvoiceId ||
                ids.has(item.InvoiceId) ||
                !item.IssuedDate
              )
                continue;
              const amount = item.PaymentCurrencyAmount ?? item.BaseCurrencyAmount;
              report.invoices.push({
                id: item.InvoiceId,
                issued: item.IssuedDate.toISOString(),
                total: charge(amount?.TotalAmount, amount?.CurrencyCode),
              });
              ids.add(item.InvoiceId);
            }
            token = nextPage(tokens, page.NextToken);
          } while (token);
          report.invoiceAccess = "available";
        } catch (error) {
          // diagnostics-ignore: Report missing invoice access separately from cost access.
          report.invoiceAccess = failedAccess(error);
          report.invoices = [];
        }
        return report;
      } finally {
        cost.destroy();
        invoices.destroy();
      }
    },
  };
}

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
