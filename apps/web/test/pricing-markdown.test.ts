import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createTranslator } from "next-intl";
import { createCopy } from "../src/i18n/copy";
import { cloudPlanSummary, type CloudPricing, type PricedPlan } from "../src/lib/pricing";
import { pricingMarkdown } from "../src/lib/pricing-markdown";

const messages = JSON.parse(
  readFileSync(new URL("../src/i18n/messages/en.json", import.meta.url), "utf8"),
);
const copy = createCopy(createTranslator({ locale: "en", messages, namespace: "Copy" }));
const plan = (name: string, monthly: number, annual: number, projects: number | null = null) =>
  ({
    id: name.toLowerCase(),
    name,
    price: { monthly, annual },
    limits: { maxProjects: projects },
    resourceLimits: { max_total_vcpus: 4, max_total_ram_mb: 16384, max_total_disk_gb: 250 },
  }) as unknown as PricedPlan;

describe("pricing markdown", () => {
  test("lists live Cloud and management prices and names the right product", () => {
    const pricing: CloudPricing = {
      available: true,
      annual: { enabled: true, monthsFree: 2 },
      tiers: [plan("Hobby", 1200, 12000), plan("Pro", 4700, 46800, 25)],
      customTiers: [],
      management: {
        monthlyCents: 500,
        includedServers: 2,
        extraServerMonthlyCents: 300,
        includedWithCloud: true,
      } as CloudPricing["management"],
    };
    const text = pricingMarkdown(pricing, copy);
    expect(text).toContain("| Hobby | $12/month | $120/year |");
    expect(text).toContain("| Pro | $47/month | $468/year | 4 | 16 GB | 250 GB | 25 | 99.9% |");
    expect(text).toMatch(/Hobby .* 99% \|/);
    expect(text).toContain("https://openship.io/sla");
    expect(text).toContain("https://openship.io/docs/guides/billing");
    expect(text).toContain("$5/month per workspace, including 2 servers.");
    expect(text).toContain("$3/month for each additional server.");
    expect(text).toContain("not related to Openship (openship.org)");
    expect(text).toContain("### How much does OpenShip Cloud cost?");
  });

  test("describes managed hosting using the catalog project limit", () => {
    const summary = (projects: number | null) =>
      cloudPlanSummary(plan("Pro", 4700, 46800, projects), copy);
    expect(summary(25)).toBe("Managed cloud hosting for up to 25 projects.");
    expect(summary(1)).toBe("Managed cloud hosting for one project.");
    expect(summary(null)).toBe("Managed cloud hosting for your projects.");
  });

  test("names no price when the Cloud catalog is unavailable", () => {
    const text = pricingMarkdown(
      { available: false, annual: { enabled: false, monthsFree: 0 }, tiers: [], customTiers: [] },
      copy,
    );
    expect(text).not.toContain("$");
    expect(text).toContain("Current Cloud prices are listed at");
  });
});
