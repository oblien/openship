import { diagnostics } from "@repo/core/diagnostics";
import { AppError } from "@repo/core";
import { publicCatalogJson, catalogRate, optionalCatalogRate } from "../public-catalog";
import type { ComputeMachineSize, ComputePriceEstimate } from "@repo/contracts";

// The Pricing Calculator includes Xen families. The VM bootstrap reads the latest
// console output, which requires Nitro. I3 bare metal is excluded separately.
const xenFamilies = new Set(
  "c1 c3 c4 cc1 cc2 cg1 cr1 d2 f1 g2 g3 g3s h1 hi1 hs1 i2 i3 m1 m2 m3 m4 p2 p3 r3 r4 t1 t2 x1 x1e".split(
    " ",
  ),
);

type AwsCatalog = { regions: Record<string, Record<string, Record<string, string>>> };

async function awsLocation(region: string, signal: AbortSignal) {
  const locations = await publicCatalogJson<Record<string, { code: string; type: string }>>(
    "https://b0.p.awsstatic.com/locations/1.0/aws/current/locations.json",
    256 * 1024,
    signal,
  );
  const location = Object.keys(locations).find(
    (name) => locations[name].code === region && locations[name].type === "AWS Region",
  );
  if (!location) throw new Error("AWS region is missing from its location directory.");

  return location;
}

function linuxCatalog(location: string, signal: AbortSignal) {
  return publicCatalogJson<AwsCatalog>(
    "https://calculator.aws/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-calc/" +
      encodeURIComponent(location) +
      "/OnDemand/Shared/Linux/NA/No%20License%20required/Yes/index.json",
    6 * 1024 * 1024,
    signal,
  );
}

function hourlyMetersBySize(rows: Record<string, string>[]) {
  const meters = new Map<string, string[]>();
  for (const row of rows) {
    if (row.Unit !== "Hrs") continue;
    const id = row["Instance Type"];
    const prices = meters.get(id);
    if (prices) prices.push(row.price);
    else meters.set(id, [row.price]);
  }
  return meters;
}

async function regionalLinuxRows(region: string, signal = AbortSignal.timeout(15_000)) {
  const location = await awsLocation(region, signal);
  const catalog = await linuxCatalog(location, signal);
  return Object.values(catalog.regions[location]);
}

export async function discoveryMachineRates(signal: AbortSignal) {
  const rows = await regionalLinuxRows(
    "us-east-1",
    AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  );
  const meters = hourlyMetersBySize(rows);
  return (size: string) => optionalCatalogRate(meters.get(size) ?? []);
}

function applyHourlyRates(sizes: ComputeMachineSize[], rows: Record<string, string>[]) {
  const meters = hourlyMetersBySize(rows);
  return sizes.map((size) => {
    const hourlyPriceUsd = optionalCatalogRate(meters.get(size.id) ?? []);
    return hourlyPriceUsd === undefined ? size : { ...size, hourlyPriceUsd };
  });
}

export async function priceAwsMachineSizes(region: string, sizes: ComputeMachineSize[]) {
  if (!sizes.length) return sizes;
  try {
    return applyHourlyRates(sizes, await regionalLinuxRows(region));
  } catch {
    diagnostics.warn(
      "aws-release",
      "The public EC2 price list is unavailable. Showing sizes without prices.",
    );
    // The public pricing service is independent of authenticated EC2 discovery.
    return sizes;
  }
}

export async function awsMachineEstimate(
  region: string,
  size: string,
  diskGiB: number,
): Promise<ComputePriceEstimate> {
  const signal = AbortSignal.timeout(18_000);
  const location = await awsLocation(region, signal);
  const base = "https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/";
  const [compute, storage, network] = await Promise.all([
    linuxCatalog(location, signal),
    publicCatalogJson<AwsCatalog>(base + "ec2/USD/current/ebs.json", 4 * 1024 * 1024, signal),
    publicCatalogJson<AwsCatalog>(base + "vpc/USD/current/vpc.json", 4 * 1024 * 1024, signal),
  ]);
  const meters = hourlyMetersBySize(Object.values(compute.regions[location]));
  return {
    currency: "USD",
    computeHourly: catalogRate(meters.get(size) ?? []),
    diskMonthly:
      diskGiB *
      catalogRate([storage.regions[location]?.["Storage General Purpose gp3 GB Mo"]?.price]),
    ipv4Hourly: catalogRate([
      network.regions[location]?.["Hourly charge for In use Public IPv4 Addresses per Hrs"]?.price,
    ]),
  };
}

/** Public, region-specific Linux On-Demand hardware metadata for roles without EC2 catalog access. */
export async function awsPublicMachineSizes(region: string): Promise<ComputeMachineSize[]> {
  try {
    const sizes: ComputeMachineSize[] = [];
    const rows = await regionalLinuxRows(region);
    for (const row of rows) {
      const id = row["Instance Type"];
      const parts = /^([a-z0-9-]+)\.([a-z0-9-]+)$/.exec(id);
      if (!parts || id.length > 64 || parts[2].startsWith("metal") || xenFamilies.has(parts[1]))
        continue;
      if (!/\b(?:Intel|AMD)\b/i.test(row["Physical Processor"])) continue;
      const vcpus = Number(row.vCPU);
      const memory = /^([\d,.]+) GiB$/.exec(row.Memory);
      const memoryGiB = Number(memory?.[1].replaceAll(",", ""));
      if (Number.isInteger(vcpus) && vcpus > 0 && Number.isFinite(memoryGiB) && memoryGiB > 0) {
        sizes.push({ id, vcpus, memoryGiB });
      }
    }
    if (!sizes.length) throw new Error("AWS catalog contains no compatible machine sizes.");
    return applyHourlyRates(sizes, rows);
  } catch {
    throw new AppError(
      "Could not read the public AWS size catalog for this region. Retry, or grant the deployment role ec2:DescribeInstanceTypes to read sizes directly from EC2.",
      502,
      "COMPUTE_SIZE_CATALOG",
    );
  }
}
