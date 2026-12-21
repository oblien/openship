import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { pricingFaqs } from "../src/app/(site)/[locale]/(marketing)/pricing/_data";
import {
  PlanFaqLink,
  PricingQuestions,
} from "../src/app/(site)/[locale]/(marketing)/pricing/pricing-questions";
import { createCopy } from "../src/i18n/copy";

const messages = JSON.parse(
  readFileSync(new URL("../src/i18n/messages/en.json", import.meta.url), "utf8"),
);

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
