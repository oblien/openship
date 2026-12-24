import { AppError, availableAwsBuildMachines, isAwsReleaseRegion, type HostingKind } from "@repo/core";
import type { ReleasePricing } from "@repo/contracts";
import { publicCatalogJson, optionalCatalogRate } from "../../public-catalog";

type Service = "CodeBuild" | "AmazonCloudFront" | "AmazonS3" | "AWSLambda";
type Dimensions = Record<
  string,
  {
    beginRange: string;
    unit: string;
    pricePerUnit: { USD?: string };
  }
>;
type Offer = {
  products: Record<string, { attributes: { usagetype: string; regionCode: string } }>;
  terms: { OnDemand: Record<string, Record<string, { priceDimensions: Dimensions }>> };
};

type Rates = Map<string, number[]>;
const cache = new Map<string, { expires: number; rates: Promise<Rates> }>();

// The first paid tier is the published marginal rate before account-wide allowances.
async function readRates(service: Service, region: string): Promise<Rates> {
  const global = service === "AmazonCloudFront";
  const path = service + "/current/" + (global ? "" : region + "/") + "index.json";
  const cached = cache.get(path);
  if (cached && cached.expires > Date.now()) return cached.rates;
  const rates = publicCatalogJson<Offer>(
    "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/" + path,
    12 * 1024 * 1024,
    AbortSignal.timeout(12_000),
  )
    .then((offer) => {
      const result: Rates = new Map();
      for (const [sku, { attributes }] of Object.entries(offer.products)) {
        if (
          (!global && attributes.regionCode !== region) ||
          attributes.usagetype.startsWith("Global-")
        )
          continue;
        const meter = global
          ? attributes.usagetype
          : attributes.usagetype.replace(/^[A-Z0-9]+-/, "");
        for (const term of Object.values(offer.terms.OnDemand[sku] ?? {})) {
          const first = Object.values(term.priceDimensions)
            .filter((d) => Number(d.pricePerUnit.USD) > 0)
            .sort((a, b) => Number(a.beginRange) - Number(b.beginRange))[0];
          if (!first) continue;
          const key = meter + "/" + first.unit;
          const prices = result.get(key) ?? [];
          prices.push(Number(first.pricePerUnit.USD));
          result.set(key, prices);
        }
      }
      return result;
    })
    .catch(() => {
      // diagnostics-ignore: Some regions have no public offer. Evict the failed lookup and keep other rates.
      if (cache.get(path)?.rates === rates) cache.delete(path);
      return new Map<string, number[]>();
    });
  if (cache.size >= 100) cache.delete(cache.keys().next().value!);
  cache.set(path, { expires: Date.now() + 3_600_000, rates });
  return rates;
}

const price = (rates: Rates, key: string, scale = 1) => {
  const rate = optionalCatalogRate(rates.get(key) ?? []);
  return rate === undefined ? null : rate * scale;
};

export async function awsReleasePricing(
  region: string,
  kind: HostingKind,
): Promise<ReleasePricing> {
  if (!isAwsReleaseRegion(region)) throw new AppError("Enter a valid AWS region.", 400);
  const node = kind === "node";
  const [build, cdn, storage, lambda] = await Promise.all([
    readRates("CodeBuild", region),
    readRates("AmazonCloudFront", region),
    readRates("AmazonS3", region),
    node ? readRates("AWSLambda", region) : new Map<string, number[]>(),
  ]);
  const deliveryGbPerMillion = { min: 50, max: 200 };
  // A millisecond per request equals a thousand vCPU-seconds per million requests.
  const cpuMsPerRequest = { min: 20, max: 100 };
  const monthly: ReleasePricing["monthly"] = [
    {
      label: "CloudFront HTTPS requests",
      perMillionRequests: true,
      quantity: 1,
      unit: "million requests",
      rate: price(cdn, "US-Requests-Tier2-HTTPS/Requests", 1e6),
    },
    {
      label: "CloudFront delivery",
      perMillionRequests: true,
      quantity: 100,
      quantityRange: deliveryGbPerMillion,
      unit: "GB",
      rate: price(cdn, "US-DataTransfer-Out-Bytes/GB"),
    },
    {
      label: "CloudFront function",
      perMillionRequests: true,
      quantity: 1,
      unit: "million executions",
      rate: price(cdn, "Executions-CloudFrontFunctions/FunctionExecutions", 1e6),
    },
    {
      label: "S3 Standard storage",
      quantity: 1,
      unit: "GB-month",
      rate: price(storage, "TimedStorage-ByteHrs/GB-Mo"),
    },
  ];
  monthly.push({
    label: node ? "CloudFront page cache lookups" : "CloudFront release lookups",
    ...(node && { requiresPageCache: true, quantityRange: { min: 0, max: 1 } }),
    perMillionRequests: true,
    quantity: 1,
    unit: "million lookups",
    rate: price(cdn, "KeyValueStore-EdgeReads/EdgeReads", 1e6),
  });
  if (node) {
    monthly.push(
      {
        label: "Lambda Web requests",
        perMillionRequests: true,
        quantity: 1,
        unit: "million requests",
        rate: price(lambda, "Lambda-Web-Request-ARM/Request", 1e6),
      },
      {
        label: "Lambda active CPU",
        perMillionRequests: true,
        quantity: 50,
        quantityRange: cpuMsPerRequest,
        unit: "thousand vCPU-seconds",
        rate: price(lambda, "Lambda-Web-vCPU-Second-ARM/vCPU-Seconds", 1000),
      },
      {
        label: "Lambda memory usage",
        quantity: 365,
        unit: "GB-hours",
        rate: price(lambda, "Lambda-Web-Memory-GB-Second-ARM/GB-Seconds", 3600),
      },
    );
  } else {
    monthly.push({
      label: "S3 origin reads",
      perMillionRequests: true,
      quantity: 100,
      unit: "thousand GETs",
      rate: price(storage, "Requests-Tier2/Requests", 1000),
    });
  }
  return {
    currency: "USD",
    machines: availableAwsBuildMachines(kind, region).map(({ size }) => ({
      id: size,
      perMinute: price(build, "Build-Min:" + (node ? "ARM" : "Linux") + ":g1." + size + "/minutes"),
    })),
    monthly,
    rangeExplanation: `The range assumes ${deliveryGbPerMillion.min}–${deliveryGbPerMillion.max} GB delivered per million requests` +
      (node ? ` and ${cpuMsPerRequest.min}–${cpuMsPerRequest.max} ms of CPU per request.` : "."),
    assumptions:
      "Both scenarios use US viewer rates and store 1 GB for the month. " +
      (node
        ? "Every request reaches Lambda. Memory averages 0.5 GB across running environments for 730 hours, including idle time."
        : "CloudFront serves 90% of requests from cache. The other 10% read from S3."),
    billingNotes:
      "Public on-demand rates exclude free allowances, credits and discounts. CodeBuild bills machine time in whole minutes, including time outside the build phase. Logging, uploads, additional data transfer, optional services and taxes are extra.",
    sources: [
      { name: "CodeBuild", url: "https://aws.amazon.com/codebuild/pricing/" },
      { name: "CloudFront", url: "https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/" },
      { name: "S3", url: "https://aws.amazon.com/s3/pricing/" },
      ...(node ? [{ name: "Lambda", url: "https://aws.amazon.com/lambda/pricing/" }] : []),
    ],
  };
}
