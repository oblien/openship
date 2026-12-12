import { getCloudPricing } from "@/lib/pricing";
import { emailMarkdown } from "@/lib/email-markdown";
import { SITE_URL } from "@/lib/sitemap-builder";

/** Same refresh window as the pricing page's Cloud catalog. */
export const revalidate = 60;

export async function GET() {
  return new Response(emailMarkdown(await getCloudPricing("en")), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Language": "en",
      Link: `<${SITE_URL}/email>; rel="canonical", <${SITE_URL}/llms.txt>; rel="describedby"; type="text/plain"`,
    },
  });
}
