import { languageAlternates, localizedHref, withoutLocale } from "@/i18n/routing";
import { APP_LOCALES } from "@repo/core/locale";
import { blogSource } from "@/lib/source";
import { SITE_URL, buildUrlset, xmlResponse, type SitemapEntry } from "@/lib/sitemap-builder";

export const dynamic = "force-static";
export const revalidate = 3600;

export function GET() {
  const entries: SitemapEntry[] = APP_LOCALES.flatMap((locale) =>
    blogSource.getPages(locale).map((page) => ({
      loc: SITE_URL + localizedHref(page.url, locale),
      alternates: languageAlternates(withoutLocale(page.url)),
      lastmod: page.data.date,
      changefreq: "monthly" as const,
      priority: 0.7,
    })),
  );
  return xmlResponse(buildUrlset(entries));
}
