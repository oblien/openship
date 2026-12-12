import { afterEach, expect, it, vi } from "vitest";

type Row = [string, string, number, number?];
function offer(region: string, rows: Row[]) {
  const products = Object.fromEntries(
    rows.map(([usagetype], sku) => [sku, { attributes: { regionCode: region, usagetype } }]),
  );
  const OnDemand = Object.fromEntries(
    rows.map(([, unit, rate, allowance], sku) => [
      sku,
      {
        plan: {
          priceDimensions: {
            ...(allowance && { free: { beginRange: "0", unit, pricePerUnit: { USD: "0" } } }),
            paid: { beginRange: String(allowance ?? 0), unit, pricePerUnit: { USD: String(rate) } },
          },
        },
      },
    ]),
  );
  return { products, terms: { OnDemand } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("quotes the selected regional architecture and the cost of a static or dynamic release", async () => {
  const region = "eu-west-1";
  const offers: Record<string, Row[]> = {
    CodeBuild: [
      ["EU-Build-Min:Linux:g1.small", "minutes", 0.006],
      ["EU-Build-Min:ARM:g1.small", "minutes", 0.004],
    ],
    AmazonS3: [
      ["EU-Requests-Tier2", "Requests", 0.0000004],
      ["EU-TimedStorage-ByteHrs", "GB-Mo", 0.025],
    ],
    AmazonCloudFront: [
      ["US-Requests-Tier2-HTTPS", "Requests", 0.000001],
      ["KeyValueStore-EdgeReads", "EdgeReads", 0.00000003],
      ["US-DataTransfer-Out-Bytes", "GB", 0.085],
      ["Executions-CloudFrontFunctions", "FunctionExecutions", 0.0000001, 2000000],
    ],
    AWSLambda: [
      ["EU-Lambda-Web-Request-ARM", "Request", 0.0000003],
      ["EU-Lambda-Web-vCPU-Second-ARM", "vCPU-Seconds", 0.00002],
      ["EU-Lambda-Web-Memory-GB-Second-ARM", "GB-Seconds", 0.000003],
    ],
  };
  const fetch = vi.fn(async (url: string) => {
    const service = Object.keys(offers).find((service) => url.includes("/" + service + "/"))!;
    expect(
      url.endsWith(
        service === "AmazonCloudFront" ? "/current/index.json" : "/current/eu-west-1/index.json",
      ),
    ).toBe(true);
    return Response.json(offer(region, offers[service]));
  });
  vi.stubGlobal("fetch", fetch);
  const { awsReleasePricing } = await import("./pricing");
  const [site, node] = await Promise.all([
    awsReleasePricing(region, "static"),
    awsReleasePricing(region, "node"),
  ]);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(site.machines[0].perMinute).toBe(0.006);
  expect(node.machines[0].perMinute).toBe(0.004);
  expect(node.machines[1].perMinute).toBeNull();
  const subtotal = (rows: typeof site.monthly) =>
    rows.reduce((v, x) => {
      expect(x.rate).not.toBeNull();
      return v + x.rate! * x.quantity;
    }, 0);
  expect(subtotal(site.monthly)).toBeCloseTo(9.665 + 0.03);
  expect(subtotal(node.monthly)).toBeCloseTo(1 + 8.5 + 0.1 + 0.025 + 0.03 + 0.3 + 1 + 365 * 0.0108);
  expect(site.monthly.filter(row => row.quantityRange).map(row => row.quantityRange))
    .toEqual([{ min: 50, max: 200 }]);
  expect(node.monthly.filter(row => row.quantityRange).map(row => row.quantityRange))
    .toEqual([{ min: 50, max: 200 }, { min: 0, max: 1 }, { min: 20, max: 100 }]);
  expect(site.monthly.filter((meter) => !meter.perMillionRequests).map((meter) => meter.label))
    .toEqual(["S3 Standard storage"]);
  expect(node.monthly.filter((meter) => !meter.perMillionRequests).map((meter) => meter.label))
    .toEqual(["S3 Standard storage", "Lambda memory usage"]);
});

it("keeps available meters when another offer fails and retries the failed service", async () => {
  let outage = true;
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("/CodeBuild/") && outage) throw new Error("offline");
    return Response.json(
      offer("us-east-1", [
        ["USE1-Build-Min:Linux:g1.small", "minutes", 0.005],
        ["US-Requests-Tier2-HTTPS", "Requests", 0.000001],
      ]),
    );
  });
  vi.stubGlobal("fetch", fetch);
  const { awsReleasePricing } = await import("./pricing");
  const first = await awsReleasePricing("us-east-1", "static");
  expect(first.machines[0].perMinute).toBeNull();
  expect(first.monthly[0].rate).toBe(1);
  outage = false;
  expect((await awsReleasePricing("us-east-1", "static")).machines[0].perMinute).toBe(0.005);
  expect(fetch).toHaveBeenCalledTimes(4);
});
