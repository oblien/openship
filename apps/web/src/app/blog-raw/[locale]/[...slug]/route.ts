import { hasLocale } from "next-intl";
import { routing, localizedHref } from "@/i18n/routing";
import { blogSource } from "@/lib/source";
import { pageToMarkdown } from "@/lib/llms";
import { SITE_URL } from "@/lib/sitemap-builder";

export const dynamic = "force-static";

export function generateStaticParams() {
  return blogSource.getPages().map(({ locale, slugs }) => ({ locale, slug: slugs }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ locale: string; slug: string[] }> },
) {
  const { locale, slug } = await params;
  if (!hasLocale(routing.locales, locale)) return new Response(null, { status: 404 });
  const page = blogSource.getPage(slug, locale);
  if (!page) return new Response(null, { status: 404 });
  const url = localizedHref(page.url, locale);
  return new Response(await pageToMarkdown({ url, data: page.data }), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Language": locale,
      Link: `<${SITE_URL}${url}>; rel="canonical", <${SITE_URL}/llms.txt>; rel="describedby"; type="text/plain"`,
    },
  });
}
