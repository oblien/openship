import { CostExplorerClient } from "@aws-sdk/client-cost-explorer";
import { InvoicingClient } from "@aws-sdk/client-invoicing";
import { afterEach, expect, it, vi } from "vitest";
import { awsBilling } from "./aws/billing";
import { azureBilling } from "./azure/billing";

const period = { start: "2026-02-01", end: "2026-03-01", current: false };
const account = "123456789012";
const aws = {
  roleArn: `arn:aws:iam::${account}:role/billing`,
  region: "eu-west-1",
  externalId: "test",
};
const awsTotal = {
  ResultsByTime: [{ Estimated: true, Total: { UnblendedCost: { Amount: "1.230", Unit: "USD" } } }],
};
const awsInvoice = {
  AccountId: account,
  BillSourceAccountsTotalCount: 1,
  BillSourceAccounts: [account],
  InvoiceId: "first",
  IssuedDate: new Date("2026-03-01T01:00:00Z"),
  BaseCurrencyAmount: { TotalAmount: "2.50", CurrencyCode: "USD" },
};
function awsGroup(amount: string, value: string, unit: string) {
  return {
    Keys: ["EC2", "BoxUsage"],
    Metrics: {
      UnblendedCost: { Amount: amount, Unit: "USD" },
      UsageQuantity: { Amount: value, Unit: unit },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps AWS monthly cost authoritative and aggregates scoped daily service and usage pages", async () => {
  const costs = vi
    .spyOn(CostExplorerClient.prototype, "send")
    .mockImplementationOnce(async () => awsTotal)
    .mockImplementationOnce(async () => ({
      ResultsByTime: [
        { TimePeriod: { Start: "2026-02-02" }, Groups: [awsGroup("0.1000000001", "0.1", "Hours")] },
      ],
      NextPageToken: "more",
    }))
    .mockImplementationOnce(async () => ({
      ResultsByTime: [
        { TimePeriod: { Start: "2026-02-02" }, Groups: [awsGroup("0.2", "7", "GB")] },
        {
          TimePeriod: { Start: "2026-02-01" },
          Groups: [awsGroup("-1e-9", "0.2", "Hours"), awsGroup("0", "99", "N/A")],
        },
      ],
    }));
  vi.spyOn(InvoicingClient.prototype, "send").mockRejectedValue(
    Object.assign(new Error("private"), { name: "AccessDeniedException" }),
  );
  const report = await awsBilling(aws).read(period);
  expect(costs).toHaveBeenCalledTimes(3);
  for (const [command] of costs.mock.calls) {
    expect(command.input).toMatchObject({
      Filter: { Dimensions: { Key: "LINKED_ACCOUNT", Values: [account] } },
      TimePeriod: { Start: period.start, End: period.end },
    });
  }
  expect(costs.mock.calls[2][0].input).toMatchObject({
    Granularity: "DAILY",
    GroupBy: [
      { Type: "DIMENSION", Key: "SERVICE" },
      { Type: "DIMENSION", Key: "USAGE_TYPE" },
    ],
    Metrics: ["UnblendedCost", "UsageQuantity"],
    NextPageToken: "more",
  });
  expect(report).toEqual({
    charges: [{ amount: "1.230", currency: "USD" }],
    costAccess: "available",
    usageAccess: "available",
    invoiceAccess: "permission",
    provisional: true,
    invoices: [],
    services: [{ name: "EC2", amount: { amount: "0.2999999991", currency: "USD" } }],
    daily: [
      { date: "2026-02-01", amount: { amount: "-0.000000001", currency: "USD" } },
      { date: "2026-02-02", amount: { amount: "0.3000000001", currency: "USD" } },
    ],
    usage: [
      { name: "EC2 · BoxUsage", value: "0.3", unit: "Hours" },
      { name: "EC2 · BoxUsage", value: "7", unit: "GB" },
    ],
  });
});

it("reads only single-account AWS invoices when Cost Explorer is denied", async () => {
  const costs = vi
    .spyOn(CostExplorerClient.prototype, "send")
    .mockRejectedValue(Object.assign(new Error("private"), { name: "AccessDenied" }));
  const invoices = vi
    .spyOn(InvoicingClient.prototype, "send")
    .mockImplementationOnce(async () => ({
      InvoiceSummaries: [
        awsInvoice,
        { ...awsInvoice, InvoiceId: "payer", BillSourceAccountsTotalCount: 2 },
      ],
      NextToken: "more",
    }))
    .mockImplementationOnce(async () => ({
      InvoiceSummaries: [
        awsInvoice,
        { ...awsInvoice, InvoiceId: "foreign", AccountId: "222233334444" },
      ],
    }));
  expect(await awsBilling(aws).read(period)).toMatchObject({
    costAccess: "permission",
    usageAccess: "permission",
    charges: [],
    invoiceAccess: "available",
    invoices: [{ id: "first", total: { currency: "USD", amount: "2.50" } }],
  });
  expect(costs).toHaveBeenCalledTimes(1);
  expect(invoices.mock.calls[1][0].input).toMatchObject({
    Selector: { ResourceType: "ACCOUNT_ID", Value: account },
    Filter: { BillingPeriod: { Year: 2026, Month: 2 } },
    NextToken: "more",
  });
});

it("drops incomplete pages independently when AWS repeats tokens", async () => {
  const costs = vi
    .spyOn(CostExplorerClient.prototype, "send")
    .mockImplementationOnce(async () => awsTotal)
    .mockImplementation(async () => ({
      ResultsByTime: [{ TimePeriod: { Start: period.start }, Groups: [awsGroup("1", "2", "GB")] }],
      NextPageToken: "loop",
    }));
  const invoices = vi.spyOn(InvoicingClient.prototype, "send").mockImplementation(async () => ({
    InvoiceSummaries: [awsInvoice],
    NextToken: "loop",
  }));
  expect(await awsBilling(aws).read(period)).toEqual({
    costAccess: "available",
    usageAccess: "unavailable",
    charges: [{ amount: "1.230", currency: "USD" }],
    invoiceAccess: "unavailable",
    invoices: [],
    provisional: true,
  });
  expect(costs).toHaveBeenCalledTimes(3);
  expect(invoices).toHaveBeenCalledTimes(2);
});

const azure = {
  tenant: "11111111-1111-1111-1111-111111111111",
  subscription: "22222222-2222-2222-2222-222222222222",
  client: "33333333-3333-3333-3333-333333333333",
  secret: "test",
  group: "dev",
};
const subscription = "https://management.azure.com/subscriptions/" + azure.subscription;
const costQuery = "/providers/Microsoft.CostManagement/query";
const groupQuery = subscription + "/resourceGroups/" + azure.group + costQuery;
function costPage(columns: string[], rows: unknown[][], nextLink?: string) {
  return Response.json({
    properties: { columns: columns.map((name) => ({ name })), rows, nextLink },
  });
}

function azureRequest() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ access_token: "stub" }));
}

it("uses group-scoped Azure POST continuations, column names and separate units and currencies", async () => {
  const request = azureRequest()
    .mockResolvedValueOnce(
      costPage(
        ["Currency", "PreTaxCost"],
        [
          ["EUR", 3],
          ["USD", 2],
        ],
      ),
    )
    .mockResolvedValueOnce(
      costPage(
        ["ServiceName", "UsageDate", "UsageQuantity", "UnitOfMeasure", "Currency", "PreTaxCost"],
        [
          ["Storage", 20260202, 1.5, "GB", "EUR", 1],
          ["Storage", 20260202, 2, "Transactions", "USD", 2],
        ],
        groupQuery + "?$skiptoken=abc%3D",
      ),
    )
    .mockResolvedValueOnce(
      costPage(
        ["UsageDate", "ServiceName", "Currency", "PreTaxCost", "UnitOfMeasure", "UsageQuantity"],
        [[20260201, "Storage", "EUR", 2, "GB", 1.1]],
      ),
    );
  const report = await azureBilling(azure, false).read(period);
  expect(request).toHaveBeenCalledTimes(4);
  for (const [url, init] of request.mock.calls.slice(1)) {
    expect(String(url).split("?")[0]).toBe(groupQuery);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      type: "ActualCost",
      timePeriod: { from: "2026-02-01T00:00:00Z", to: "2026-02-28T23:59:59.000Z" },
    });
  }
  expect(new URL(String(request.mock.calls[3][0])).searchParams.get("$skiptoken")).toBe("abc=");
  expect(request.mock.calls[3][1]?.body).toBe(request.mock.calls[2][1]?.body);
  expect(JSON.parse(String(request.mock.calls[2][1]?.body)).dataset).toMatchObject({
    granularity: "Daily",
    aggregation: { totalUsage: { name: "UsageQuantity", function: "Sum" } },
    grouping: [{ name: "ServiceName" }, { name: "UnitOfMeasure" }],
  });
  expect(report).toMatchObject({
    costAccess: "available",
    invoiceAccess: "portal",
    usageAccess: "available",
    services: [
      { name: "Storage", amount: { amount: "3", currency: "EUR" } },
      { name: "Storage", amount: { amount: "2", currency: "USD" } },
    ],
    daily: [
      { date: "2026-02-01", amount: { amount: "2", currency: "EUR" } },
      { date: "2026-02-02", amount: { amount: "1", currency: "EUR" } },
      { date: "2026-02-02", amount: { amount: "2", currency: "USD" } },
    ],
    usage: [
      { name: "Storage", value: "2.6", unit: "GB" },
      { name: "Storage", value: "2", unit: "Transactions" },
    ],
  });
});

it("rejects Azure continuations outside the resource group and discards partial costs", async () => {
  const request = azureRequest().mockResolvedValueOnce(
    costPage(
      ["Currency", "PreTaxCost"],
      [["USD", 2]],
      subscription + costQuery + "?$skiptoken=foreign",
    ),
  );
  expect(await azureBilling(azure, false).read(period)).toMatchObject({
    costAccess: "unavailable",
    charges: [],
    invoiceAccess: "portal",
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it("retains Azure service costs when usage aggregation is unsupported and invoice access is denied", async () => {
  const request = azureRequest()
    .mockResolvedValueOnce(costPage(["Currency", "PreTaxCost"], [["USD", 4]]))
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(
      costPage(
        ["Currency", "PreTaxCost", "ServiceName", "UsageDate"],
        [["USD", 4, "Compute", 20260203]],
      ),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await azureBilling(azure, true).read(period)).toMatchObject({
    costAccess: "available",
    usageAccess: "portal",
    invoiceAccess: "permission",
    services: [{ name: "Compute", amount: { amount: "4", currency: "USD" } }],
  });
  expect(JSON.parse(String(request.mock.calls[3][1]?.body)).dataset.grouping).toEqual([
    { type: "Dimension", name: "ServiceName" },
  ]);
  expect(String(request.mock.calls[4][0])).toContain(
    "/billingSubscriptions/" + azure.subscription + "/invoices",
  );
});

it("loads scoped Azure invoices even when subscription costs are denied", async () => {
  const properties = {
    subscriptionId: azure.subscription,
    invoiceDate: period.end,
    billedAmount: { currency: "EUR", value: 5 },
  };
  azureRequest()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({
        value: [
          { name: "allowed", properties },
          { name: "foreign", properties: { ...properties, subscriptionId: "other" } },
        ],
      }),
    );
  expect(await azureBilling(azure, true).read(period)).toMatchObject({
    costAccess: "permission",
    usageAccess: "permission",
    invoiceAccess: "available",
    invoices: [{ id: "allowed", total: { currency: "EUR", amount: "5" } }],
  });
});

it("keeps costs on AWS without fabricating a quantity when no metered unit is returned", async () => {
  vi.spyOn(CostExplorerClient.prototype, "send")
    .mockImplementationOnce(async () => awsTotal)
    .mockImplementationOnce(async () => ({
      ResultsByTime: [
        { TimePeriod: { Start: period.start }, Groups: [awsGroup("1.23", "50", "N/A")] },
      ],
    }));
  vi.spyOn(InvoicingClient.prototype, "send").mockImplementation(async () => ({
    InvoiceSummaries: [],
  }));
  const report = await awsBilling(aws).read(period);
  expect(report.usage).toBeUndefined();
  expect(report.usageAccess).toBe("portal");
  expect(report.daily).toEqual([
    { date: period.start, amount: { amount: "1.23", currency: "USD" } },
  ]);
});

it("treats Azure 204 as a successful empty month and does not request details", async () => {
  const request = azureRequest().mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await azureBilling(azure, false).read({ ...period, current: true })).toMatchObject({
    costAccess: "available",
    usageAccess: "available",
    charges: [],
    provisional: true,
    invoiceAccess: "portal",
  });
  expect(request).toHaveBeenCalledTimes(2);
});
