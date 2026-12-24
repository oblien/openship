import { describe, expect, test } from "bun:test";
import { createTranslator } from "next-intl";
import { APP_LOCALES } from "@repo/core/locale";
import { createCopy, messageKey } from "../src/i18n/copy";
import english from "../src/i18n/messages/en.json";
import { FEATURES } from "../src/lib/features";
import { productMarkdown } from "../src/lib/product-markdown";

const copyKeys: Record<string, string> = english.Copy;
const strings = (feature: (typeof FEATURES)[number]) => [
  feature.title,
  feature.tagline,
  feature.summary,
  ...feature.body,
  ...feature.highlights.flatMap((item) => [item.title, item.desc]),
  ...(feature.availability ? [feature.availability] : []),
  ...(feature.faq ?? []).flatMap((item) => [item.q, item.a]),
];

describe("feature questions", () => {
  const withFaq = FEATURES.filter((feature) => feature.faq?.length);

  test("pages with questions have translatable copy", () => {
    expect(withFaq.length).toBeGreaterThan(0);
    expect(copyKeys[messageKey("Common questions")]).toBe("Common questions");
    for (const feature of withFaq)
      for (const text of strings(feature)) expect(copyKeys[messageKey(text)]).toBe(text);
  });

  for (const locale of APP_LOCALES) {
    test(`${locale} Markdown pages include each question and answer`, async () => {
      const messages = (await import(`../src/i18n/messages/${locale}.json`)).default;
      const copy = createCopy(createTranslator({ locale, messages, namespace: "Copy" }));
      for (const feature of withFaq) {
        const text = productMarkdown(`/features/${feature.slug}`, copy, locale, true);
        expect(text).toContain(`## ${copy("Common questions")}`);
        for (const item of feature.faq ?? []) {
          expect(text).toContain(`### ${copy(item.q)}`);
          expect(text).toContain(copy(item.a));
        }
      }
    });
  }
});
