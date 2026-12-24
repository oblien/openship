import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createTranslator } from "next-intl";
import { PRICING } from "@repo/core";
import { pricingFaqs } from "../src/app/(site)/[locale]/(marketing)/pricing/_data";
import { createCopy } from "../src/i18n/copy";
import { cloudPlanSummary, freeStaticPlan, type CloudPricing, type PricedPlan } from "../src/lib/pricing";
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
  test("publishes every plan's questions once, even if pricing is unavailable", () => {
    const pricing: CloudPricing = {
      available: false,
      annual: { enabled: false, monthsFree: 0 },
      tiers: [],
      customTiers: [],
    };
    const faqs = pricingFaqs(pricing, copy);
    const text = pricingMarkdown(pricing, copy);
    expect(faqs.compute[0]?.q).toContain("after the first month or year");
    expect(text).toContain("keep the same plan");
    expect(text).toContain("temporary discount");
    expect(faqs.compute.some(({ a }) => a.includes("physical CPU cores"))).toBe(true);
    expect(faqs.manage[0]?.link?.href).toBe("/docs/guides/custom-servers");
    const routing = faqs.manage.find(({ q }) => q.includes("traffic"))?.a;
    expect(routing).toContain("requests go straight to that server");
    expect(routing).toContain("separately over SSH");
    const providers = faqs.manage.find(({ link }) => link?.href === "/docs/guides/cloud-account-destinations");
    expect(providers?.a).toContain("Each VM you add or create uses one server slot");
    expect(providers?.a).toContain("Cloudflare Worker");
    expect(text).toContain("https://openship.io/docs/guides/cloud-account-destinations");
    expect(faqs.manage.some(({ a }) => a.includes("passphrases at rest"))).toBe(true);
    expect(faqs.mail.some(({ a }) => a.includes("10 extra sends per MB"))).toBe(true);
    expect(text).toContain("https://openship.io/privacy#support-access");
    const questions = Object.values(faqs).flat().map(({ q }) => q);
    expect(new Set(questions).size).toBe(questions.length);
    expect([...text.matchAll(/^### (.+)$/gm)].map((match) => match[1])).toEqual(questions);
  });

  test("lists live Cloud and management prices and names the right product", () => {
    const pricing: CloudPricing = {
      available: true,
      annual: { enabled: true, monthsFree: 2 },
      tiers: [plan("Hobby", 1200, 12000), plan("Pro", 4700, 46800, 25)],
      customTiers: [],
      management: {
        monthlyCents: 500,
        annual: { basicCents: 5000, priorityCents: 10000, extraServerCents: 3000 },
        priorityMonthlyCents: 1000,
        includedServers: 3,
        priorityIncludedServers: 5,
        extraServerMonthlyCents: 300,
        includedWithCloud: false,
      } as CloudPricing["management"],
    };
    const text = pricingMarkdown(pricing, copy);
    expect(text).toContain("| Hobby | $12/month | $120/year |");
    expect(text).toContain("| Pro | $47/month | $468/year | 4 | 16 GB | 250 GB | 25 | 99.9% |");
    expect(text).toMatch(/Hobby .* 99% \|/);
    expect(text).toContain("https://openship.io/sla");
    expect(text).toContain("https://openship.io/docs/guides/billing");
    expect(text).toContain("$5/month per workspace, including 3 servers.");
    expect(text).toContain("Manage Priority costs $10/month per workspace, including 5 servers");
    expect(text).toContain("Both plans support your own VPS and VMs in your AWS, Azure or Google Cloud account");
    expect(text).toContain("$3/month for each additional server.");
    expect(text).toContain("Basic $50, Priority $100, each extra server $30");
    expect(text).toContain("not related to Openship (openship.org)");
    expect(text).toContain("### How much does OpenShip Cloud cost?");
    expect(text).toContain("Cloud plans start at $12/month.");
    expect(text).not.toContain("Paid Cloud Spaces include basic management");
  });

  test("offers free static hosting only when the live catalog has a free project", () => {
    const pricing = {
      available: true,
      annual: { enabled: false, monthsFree: 0 },
      tiers: [plan("Hobby", 1200, 12000)],
      customTiers: [],
    } as CloudPricing;
    const guide = "/docs/guides/free-static-hosting";
    expect(pricingMarkdown(pricing, copy)).not.toContain(guide);

    const free = plan("Free", 0, 0, 1);
    free.limits.workloads = ["static"];
    const catalog = {
      ...pricing, provider: "oblien" as const, locale: "en", ui: {},
      plans: [free, ...pricing.tiers], freeStaticHosting: PRICING.oblien.freeStaticHosting,
    };
    expect(freeStaticPlan({ ...catalog, freeStaticHosting: undefined })).toBeUndefined();
    expect(freeStaticPlan({
      ...catalog, freeStaticHosting: { ...catalog.freeStaticHosting, maxBytes: 500_000 },
    })).toBeUndefined();
    for (const disabled of [
      { ...free, availableForPurchase: false },
      { ...free, price: { monthly: 500, annual: null } },
      { ...free, limits: { ...free.limits, maxProjects: 0 } },
      { ...free, limits: { ...free.limits, workloads: [] } },
    ]) expect(freeStaticPlan({ ...catalog, plans: [disabled] })).toBeUndefined();

    const text = pricingMarkdown({ ...pricing, freeTier: freeStaticPlan(catalog) }, copy);
    expect(text).toContain("Free plan: $0, no payment card.");
    expect(text).toContain("25 MB and 1,000 files");
    expect(text).toContain("### Can I host a static site for free?");
    expect(text).toContain(`https://openship.io${guide}`);
  });

  test("prices email separately using the cheapest purchasable tier for each product", () => {
    const pricing: CloudPricing = {
      available: true,
      annual: { enabled: false, monthsFree: 0 },
      tiers: [plan("Hobby", 1200, 12000)],
      customTiers: [],
      mail: {
        tiers: [
          { checkoutPlan: null, monthlyCents: 0, sendingMonthlyCents: 0 },
          { checkoutPlan: "team", monthlyCents: 800, sendingMonthlyCents: 500 },
          { checkoutPlan: "solo", monthlyCents: 300, sendingMonthlyCents: 100 },
        ],
      } as CloudPricing["mail"],
    };
    const text = pricingMarkdown(pricing, copy);
    expect(text).toContain("Sending API from $1/month");
    expect(text).toContain("Shared mailboxes from $3/month");
    expect(text).not.toContain("free shared mailboxes");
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
    expect(text).not.toContain("## OpenShip Mail");
    expect(text).toContain("Current Cloud prices are listed at");
  });
});
