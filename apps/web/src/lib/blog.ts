import type { FeatureIllustrationName } from "@repo/ui/illustrations";
import type { AppLocale } from "@repo/core/locale";
import { localizedHref, withoutLocale } from "@/i18n/routing";
import { shareImageFor } from "./share-cards";
import { SITE_URL } from "./sitemap-builder";
import { blogSource } from "./source";

export type BlogPost = ReturnType<typeof blogSource.getPages>[number];

export const articleIllustrations: Record<string, FeatureIllustrationName | undefined> = {
  "docker-build-service-skipped": "compose-multi-service",
  "cloud-migration-rollback": "backups-restore",
};

export function blogDate(raw: string, locale: AppLocale, month: "short" | "long" = "short") {
  return new Date(raw).toLocaleDateString(locale, {
    year: "numeric",
    month,
    day: "numeric",
    timeZone: "UTC",
  });
}

export function blogPosts(locale: AppLocale) {
  const posts = blogSource.getPages(locale);
  return posts.slice().sort((a, b) => (b.data.date ?? "").localeCompare(a.data.date ?? ""));
}

export function blogAlternates(path: string, locale: AppLocale) {
  const canonical = localizedHref(path, locale);
  return {
    canonical,
    types: {
      "application/rss+xml": localizedHref("/blog/rss.xml", locale),
      ...(withoutLocale(path) !== "/blog" && { "text/markdown": canonical + ".md" }),
    },
  };
}

export function blogPosting({ url, data }: BlogPost, locale: AppLocale) {
  const canonical = SITE_URL + localizedHref(url, locale);
  const image = shareImageFor(withoutLocale(url));
  const publisher = {
    "@type": "Organization",
    "@id": SITE_URL + "/#organization",
    name: "OpenShip",
    url: SITE_URL,
  };
  return {
    "@type": "BlogPosting",
    headline: data.title,
    description: data.description,
    url: canonical,
    mainEntityOfPage: { "@type": "WebPage", "@id": canonical },
    image: image && SITE_URL + image.url,
    inLanguage: locale,
    datePublished: data.date,
    articleSection: data.category,
    author:
      data.author && data.author !== "OpenShip Team"
        ? { "@type": "Person", name: data.author }
        : publisher,
    publisher,
  };
}
