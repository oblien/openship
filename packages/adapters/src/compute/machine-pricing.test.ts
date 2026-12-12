import { afterEach, expect, it, vi } from "vitest";
import { awsMachineEstimate } from "./aws/public-catalog";
import { azureMachineEstimate } from "./azure/retail-prices";

afterEach(() => vi.restoreAllMocks());

it("matches the exact regional on-demand AWS size, gp3 capacity and in-use IPv4 meter", async () => {
  const location = "EU (Ireland)";
  const regions = (rows: Record<string, unknown>) =>
    Response.json({ regions: { [location]: rows } });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(init?.headers).toBeUndefined();
    const url = String(input);
    if (url.endsWith("locations.json"))
      return Response.json({ [location]: { code: "eu-west-1", type: "AWS Region" } });
    if (url.endsWith("ebs.json"))
      return regions({ "Storage General Purpose gp3 GB Mo": { price: "0.11" } });
    if (url.endsWith("vpc.json"))
      return regions({
        "Hourly charge for In use Public IPv4 Addresses per Hrs": { price: "0.007" },
        "Hourly charge for Idle Public IPv4 Addresses per Hrs": { price: "0.1" },
      });
    expect(decodeURIComponent(url)).toContain(location + "/OnDemand/Shared/Linux/");
    return regions({
      a: { "Instance Type": "t3.small", Unit: "Hrs", price: "0.028" },
      b: { "Instance Type": "t3.medium", Unit: "Hrs", price: "0.1" },
    });
  });
  await expect(awsMachineEstimate("eu-west-1", "t3.small", 100)).resolves.toEqual({
    currency: "USD",
    computeHourly: 0.028,
    diskMonthly: 11,
    ipv4Hourly: 0.007,
  });
  expect(fetch).toHaveBeenCalledTimes(4);
  await expect(awsMachineEstimate("eu-west-1", "unknown", 30)).rejects.toThrow();
});

it("prices Azure Linux pay-as-you-go with the next disk tier and one standard address", async () => {
  const size = "Standard_B2s";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(init?.credentials).toBe("omit");
    const url = new URL(String(input));
    expect(url.origin).toBe("https://prices.azure.com");
    const filter = url.searchParams.get("$filter")!;
    expect(filter).toContain("armRegionName eq 'eastus' and priceType eq 'Consumption'");
    const base = {
      currencyCode: "USD",
      armRegionName: "eastus",
      type: "Consumption",
      tierMinimumUnits: 0,
      unitOfMeasure: "1 Hour",
    };
    const vm = {
      ...base,
      armSkuName: size,
      meterName: "B2s",
      productName: "Virtual Machines BS Series",
      retailPrice: 0.04,
    };
    let items;
    if (filter.includes("armSkuName eq '" + size + "'"))
      items = [
        vm,
        { ...vm, meterName: "B2s Spot", retailPrice: 0.003 },
        { ...vm, productName: "Virtual Machines BS Series Windows", retailPrice: 0.06 },
        { ...vm, type: "Reservation", retailPrice: 123 },
      ];
    else if (filter.includes("E6 LRS Disk"))
      items = [
        {
          ...base,
          unitOfMeasure: "1/Month",
          productName: "Standard SSD Managed Disks",
          meterName: "E6 LRS Disk",
          retailPrice: 5,
        },
      ];
    else if (filter.includes("Standard IPv4 Static Public IP"))
      items = [
        {
          ...base,
          productName: "IP Addresses",
          meterName: "Standard IPv4 Static Public IP",
          retailPrice: 0.005,
        },
      ];
    else throw Error("Unexpected meter");
    return Response.json({ Items: items, NextPageLink: null });
  });
  await expect(azureMachineEstimate("eastus", size, 33)).resolves.toEqual({
    currency: "USD",
    computeHourly: 0.04,
    diskMonthly: 5,
    ipv4Hourly: 0.005,
  });
});
