import { getLocale } from "next-intl/server";
import { localizedMetadata } from "@/i18n/metadata";

import { getCopy } from "@/i18n/copy-server";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import {
  articleIllustrations,
  blogDate,
  blogAlternates,
  blogPosting,
  blogPosts,
  type BlogPost,
} from "@/lib/blog";
import { SITE_URL } from "@/lib/sitemap-builder";
import { localizedHref } from "@/i18n/routing";
import { StructuredData } from "@/components/marketing/structured-data";
import { Icon } from "@repo/ui/icons";
import type { Metadata, ResolvingMetadata } from "next";
import { inheritSocialImages } from "@/lib/social-metadata";

type SearchParams = Promise<{ category?: string | string[] }>;

function selectedCategory(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.toLowerCase() || "all";
}

function getCategories(pages: BlogPost[]) {
  const set = new Set<string>();
  pages.forEach((p) => {
    if (p.data?.category) set.add(p.data.category);
  });
  return [
    { name: "All", slug: "all" },
    ...[...set].sort().map((c) => ({ name: c, slug: c.toLowerCase() })),
  ];
}

const title = "Cloud hosting and deployment guides";
const description =
  "Choose a hosting model, plan a migration and run your apps in production. Practical guides and engineering notes from OpenShip.";
const guides = [
  { label: "Self-hosting", href: "/docs/cloud/hosting-options", icon: "server" },
  { label: "Docker Compose deployments", href: "/docs/cloud/compose-healthchecks", icon: "layers" },
  { label: "Migrations", href: "/docs/cloud/dns-cutover", icon: "migration" },
] as const;

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const locale = await getLocale();
  const socialTitle = `${title} - OpenShip`;

  const metadata: Metadata = {
    title,
    description,
    openGraph: {
      title: socialTitle,
      description,
      url: localizedHref("/blog", locale),
      siteName: "OpenShip",
      type: "website",
    },
    twitter: {
      card: "summary_large_image",
      title: socialTitle,
      description,
    },
    alternates: blogAlternates("/blog", locale),
  };
  return localizedMetadata(await inheritSocialImages(metadata, parent));
}

export default async function BlogPage({ searchParams }: { searchParams: SearchParams }) {
  const copy = await getCopy();
  const locale = await getLocale();

  const all = blogPosts(locale);
  const categories = getCategories(all);
  const requested = selectedCategory((await searchParams).category);
  const category = categories.find(({ slug }) => slug === requested)?.slug ?? "all";
  const pages =
    category === "all" ? all : all.filter((post) => post.data.category?.toLowerCase() === category);

  const featured = pages[0] || null;
  const rest = pages.slice(1);
  const illustration = featured && articleIllustrations[featured.slugs[0]];

  const blogStructuredData = {
    "@context": "https://schema.org",
    "@type": "Blog",
    name: copy("OpenShip Blog"),
    description: copy(description),
    url: SITE_URL + localizedHref("/blog", locale),
    inLanguage: locale,
    publisher: { "@id": SITE_URL + "/#organization" },
    blogPost: pages.map((page) => blogPosting(page, locale)),
  };

  return (
    <>
      <StructuredData data={blogStructuredData} />

      <main className="res-main">
        <section className="res-hero">
          <div>
            <span className="res-eyebrow">{copy("The OpenShip blog")}</span>
            <h1 className="res-title">{copy(title)}</h1>
            <p className="res-sub">{copy(description)}</p>
            <Link href="/blog/rss.xml" prefetch={false} className="res-feed">
              {copy("Follow via RSS ")}
              <Icon name="arrow-up-right" size={16} />
            </Link>
          </div>
          <nav className="res-guides" aria-label={copy("Cloud guides")}>
            <Link href="/docs/cloud">
              {copy("Cloud guides")} <Icon name="arrow-up-right" size={17} />
            </Link>
            {guides.map((guide) => (
              <Link key={guide.href} href={guide.href}>
                <Icon name={guide.icon} size={17} />
                {copy(guide.label)}
              </Link>
            ))}
          </nav>
        </section>

        <nav className="res-tabs" aria-label={copy("Categories")}>
          {categories.map((cat) => {
            const href =
              cat.slug === "all" ? "/blog" : `/blog?category=${encodeURIComponent(cat.slug)}`;
            const active = category === cat.slug;
            return (
              <Link
                key={cat.slug}
                href={href}
                className="res-tab"
                data-active={active ? "true" : "false"}
                aria-current={active ? "page" : undefined}
              >
                {copy(cat.name)}
              </Link>
            );
          })}
        </nav>

        {featured && (
          <Link href={featured.url} className="res-featured">
            <div>
              <div className="res-featured-row">
                <div className="res-featured-flag">{copy("Featured")}</div>
                <span className="res-featured-tag">{copy(featured.data.category || "Post")}</span>
              </div>
              <h2 className="res-featured-title">{copy(featured.data.title)}</h2>
              {featured.data.description && (
                <p className="res-featured-desc">{copy(featured.data.description)}</p>
              )}
              <div className="res-featured-meta">
                <div className="res-avatar" aria-hidden="true">
                  {(featured.data.author || "O")[0].toUpperCase()}
                </div>
                <span className="res-meta-name">{featured.data.author || "OpenShip Team"}</span>
                {featured.data.date && (
                  <>
                    <span className="res-meta-dot" aria-hidden="true" />
                    <time dateTime={featured.data.date}>
                      {blogDate(featured.data.date, locale)}
                    </time>
                  </>
                )}
              </div>
            </div>
            {illustration && (
              <FeatureIllustration name={illustration} className="res-featured-art" />
            )}
          </Link>
        )}

        {rest.length > 0 && (
          <div className="res-grid">
            {rest.map((post) => (
              <Link key={post.url} href={post.url} className="res-card">
                <div className="res-card-top">
                  <span className="res-card-tag">{copy(post.data.category || "Post")}</span>
                  {post.data.date && (
                    <time className="res-card-date" dateTime={post.data.date}>
                      {blogDate(post.data.date, locale)}
                    </time>
                  )}
                </div>
                <h2 className="res-card-title">{copy(post.data.title)}</h2>
                {post.data.description && (
                  <p className="res-card-desc">{copy(post.data.description)}</p>
                )}
                <div className="res-card-foot">
                  <div className="res-avatar" aria-hidden="true">
                    {(post.data.author || "O")[0].toUpperCase()}
                  </div>
                  <span>{post.data.author || "OpenShip Team"}</span>
                </div>
              </Link>
            ))}
          </div>
        )}

        {pages.length === 0 && (
          <p className="res-empty">{copy("No posts found in this category yet.")}</p>
        )}
      </main>
    </>
  );
}
