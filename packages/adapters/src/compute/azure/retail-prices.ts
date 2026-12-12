import type { ComputePriceEstimate } from "@repo/contracts";
import { catalogRate, publicCatalogJson } from "../public-catalog";

interface RetailMeter {
  currencyCode: string;
  armRegionName: string;
  type: string;
  productName: string;
  meterName: string;
  armSkuName: string;
  unitOfMeasure: string;
  tierMinimumUnits: number;
  retailPrice: number;
}

// Standard SSD LRS bills the smallest tier that accommodates the provisioned disk.
const diskTiers = [
  [32, "E4"],
  [64, "E6"],
  [128, "E10"],
  [256, "E15"],
  [512, "E20"],
  [1024, "E30"],
  [2048, "E40"],
  [4096, "E50"],
] as const;

export async function azureMachineEstimate(
  region: string,
  size: string,
  diskGiB: number,
): Promise<ComputePriceEstimate> {
  const tier = diskTiers.find(([capacity]) => capacity >= diskGiB)?.[1];
  if (!tier || !/^[a-z0-9-]{1,32}$/.test(region) || !/^[a-zA-Z0-9._-]{1,64}$/.test(size))
    throw new Error("Invalid regional configuration.");
  const signal = AbortSignal.timeout(18_000);
  async function rate(filter: string, unit: string, match: (m: RetailMeter) => boolean) {
    const url = new URL("https://prices.azure.com/api/retail/prices");
    url.searchParams.set(
      "$filter",
      "armRegionName eq '" + region + "' and priceType eq 'Consumption' and " + filter,
    );
    const page = await publicCatalogJson<{ Items: RetailMeter[]; NextPageLink: string | null }>(
      url,
      1024 * 1024,
      signal,
    );
    if (page.NextPageLink) throw new Error("Incomplete Azure retail price results.");
    const meters = page.Items.filter(
      (m) =>
        m.currencyCode === "USD" &&
        m.armRegionName === region &&
        m.type === "Consumption" &&
        m.tierMinimumUnits === 0 &&
        m.unitOfMeasure === unit &&
        match(m),
    );
    return catalogRate(meters.map((m) => m.retailPrice));
  }
  const diskMeter = tier + " LRS Disk";
  const ipMeter = "Standard IPv4 Static Public IP";
  const [computeHourly, diskMonthly, ipv4Hourly] = await Promise.all([
    rate(
      "serviceName eq 'Virtual Machines' and armSkuName eq '" + size + "'",
      "1 Hour",
      (m) =>
        m.armSkuName === size &&
        !/windows|spot|low priority/i.test(m.productName + " " + m.meterName),
    ),
    rate(
      "serviceName eq 'Storage' and meterName eq '" + diskMeter + "'",
      "1/Month",
      (m) => m.productName === "Standard SSD Managed Disks" && m.meterName === diskMeter,
    ),
    rate(
      "serviceName eq 'Virtual Network' and productName eq 'IP Addresses' and meterName eq '" +
        ipMeter +
        "'",
      "1 Hour",
      (m) => m.productName === "IP Addresses" && m.meterName === ipMeter,
    ),
  ]);
  return { currency: "USD", computeHourly, diskMonthly, ipv4Hourly };
}
