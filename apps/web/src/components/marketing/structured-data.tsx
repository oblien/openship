import type { AppLocale } from "@repo/core/locale";
import { localizedHref } from "@/i18n/routing";
import { SITE_URL } from "@/lib/sitemap-builder";

/** Escape markup even though the data is editorial, not user input. */
export function StructuredData({ data }: { data: Record<string, unknown> }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}

export function BreadcrumbData({
  locale,
  items,
}: {
  locale: AppLocale;
  items: [name: string, href: string][];
}) {
  return (
    <StructuredData
      data={{
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: items.map(([name, href], index) => ({
          "@type": "ListItem",
          position: index + 1,
          name,
          item: SITE_URL + localizedHref(href, locale),
        })),
      }}
    />
  );
}
