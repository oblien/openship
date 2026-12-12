import { CostExplorerClient, GetCostAndUsageCommand } from "@aws-sdk/client-cost-explorer";
import { InvoicingClient, ListInvoiceSummariesCommand } from "@aws-sdk/client-invoicing";
import { AppError, type ProviderBillingData, type ProviderCharge } from "@repo/core";
import {
  Breakdown,
  charge,
  failedAccess,
  nextPage,
  readCosts,
  type Period,
} from "../provider-billing";
import { awsAccountAccess, type AwsAccountOptions } from "./account";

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
