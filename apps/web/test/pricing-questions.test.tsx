import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { managementPricing } from "@repo/core";
import { ManagementPlans } from "../src/app/(site)/[locale]/(marketing)/pricing/management-plans";
import { PricingHero } from "../src/app/(site)/[locale]/(marketing)/pricing/pricing-hero";
import { pricingFaqs } from "../src/app/(site)/[locale]/(marketing)/pricing/_data";
import {
  PlanFaqLink,
  PricingQuestions,
} from "../src/app/(site)/[locale]/(marketing)/pricing/pricing-questions";
import { createCopy } from "../src/i18n/copy";

const messages = JSON.parse(
  readFileSync(new URL("../src/i18n/messages/en.json", import.meta.url), "utf8"),
);

test("pricing shows the Compute renewal promise and Manage destinations before opening the FAQ", () => {
  const management = managementPricing(true);
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <PricingHero
        pricing={{ available: true, tiers: [], customTiers: [], annual: { enabled: true, monthsFree: 2 }, management }}
      />
      <ManagementPlans management={management} faq={null} />
    </NextIntlClientProvider>,
  );
  expect(html).toContain("Same price at renewal");
  expect(html).toContain("Bring your own VPS or cloud account");
  const cards = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/g) ?? [];
  expect(cards).toHaveLength(4);
  const trials = cards.filter(card => card.includes("Try Basic free"));
  expect(trials).toHaveLength(2);
  for (const card of trials) {
    // The trial belongs in the header so it never consumes a separate pricing grid row.
    const header = card.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
    expect(header).toContain("One month free · No card required");
    expect(card).toContain("plan=basic");
  }
  for (const card of cards) expect(card).toMatch(/VPS.*AWS.*Azure.*Google Cloud/);
  expect(html).toContain('href="/docs/guides/custom-servers"');
  expect(html).toContain('href="/docs/guides/cloud-account-destinations"');
});

test("plan links and the FAQ navigation share one server-rendered set of answers", () => {
  const copy = createCopy(createTranslator({ locale: "en", messages, namespace: "Copy" }));
  const faqs = pricingFaqs(
    { available: false, tiers: [], customTiers: [], annual: { enabled: false, monthsFree: 0 } },
    copy,
  );
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <PlanFaqLink plan="compute" />
      <PlanFaqLink plan="manage" />
      <PlanFaqLink plan="mail" />
      <PricingQuestions faqs={faqs} />
    </NextIntlClientProvider>,
  );

  for (const [key, questions] of Object.entries(faqs)) {
    expect(html.match(new RegExp(`href="#faq-${key}"`, "g"))).toHaveLength(key === "general" ? 1 : 2);
    const group = html.split(`id="faq-${key}"`);
    expect(group).toHaveLength(2);
    const panel = group[1]!.split("</section>")[0]!;
    expect(panel.match(/<details /g)).toHaveLength(questions.length);
    for (const { q, a } of questions) {
      expect(panel).toContain(renderToStaticMarkup(<>{q}</>));
      expect(panel).toContain(renderToStaticMarkup(<>{a}</>));
    }
  }
});
