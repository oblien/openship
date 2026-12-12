import { createTranslator } from "next-intl";
import { createCopy } from "@/i18n/copy";
import { loadCatalog } from "@/i18n/catalogs";
import { getCloudPricing } from "@/lib/pricing";
import { pricingMarkdown } from "@/lib/pricing-markdown";
import { SITE_URL } from "@/lib/sitemap-builder";

/** Same refresh window as the pricing page's Cloud catalog. */
export const revalidate = 60;

export async function GET() {
  const messages = await loadCatalog("en");
  const copy = createCopy(createTranslator({ locale: "en", messages, namespace: "Copy" }));
  return new Response(pricingMarkdown(await getCloudPricing("en"), copy), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Language": "en",
      Link: `<${SITE_URL}/pricing>; rel="canonical", <${SITE_URL}/llms.txt>; rel="describedby"; type="text/plain"`,
    },
  });
}
