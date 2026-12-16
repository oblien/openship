import type { Metadata, ResolvingMetadata } from "next";
import { getLocale } from "next-intl/server";
import { Icon } from "@repo/ui/icons";
import { StructuredData } from "@/components/marketing/structured-data";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { blogAlternates, blogPosting, blogPosts } from "@/lib/blog";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import { PostCard } from "./post-card";

type Props = { searchParams: Promise<{ category?: string | string[]; q?: string | string[] }> };
const title = "Cloud hosting and deployment guides";
const description =
  "Choose a hosting model, plan a migration and run your apps in production. Practical guides and engineering notes from OpenShip.";

function first(value?: string | string[]) {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export async function generateMetadata(
  { searchParams }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const locale = await getLocale();
  const params = await searchParams;
  const socialTitle = `${title} - OpenShip`;
  const metadata: Metadata = {
    title,
    description,
    ...(first(params.q) || first(params.category)
      ? { robots: { index: false, follow: true } }
      : {}),
    openGraph: {
      title: socialTitle,
      description,
      url: localizedHref("/blog", locale),
      siteName: "OpenShip",
      type: "website",
    },
    twitter: { card: "summary_large_image", title: socialTitle, description },
    alternates: blogAlternates("/blog", locale),
  };
  return localizedMetadata(await inheritSocialImages(metadata, parent));
}

export default async function BlogPage({ searchParams }: Props) {
  const [copy, locale, params] = await Promise.all([getCopy(), getLocale(), searchParams]);
  const all = blogPosts(locale);
  const categories = ["All", ...new Set(all.map(({ data }) => data.category || "Post"))];
  const current =
    categories.find((key) => key.toLowerCase() === first(params.category).toLowerCase()) ?? "All";
  const query = first(params.q).slice(0, 100);
  const terms = query.toLocaleLowerCase(locale).split(/\s+/);
  const pages = all.filter(({ data, slugs }) => {
    if (current !== "All" && (data.category || "Post") !== current) return false;
    if (!query) return true;
    const text = [
      data.title,
      data.description,
      copy(data.category),
      slugs.join(" ").replaceAll("-", " "),
    ]
      .join(" ")
      .toLocaleLowerCase(locale);
    return terms.every((term) => text.includes(term));
  });
  const featured =
    current === "All" && !query ? (pages.find(({ data }) => data.featured) ?? pages[0]) : undefined;
  const rest = featured ? pages.filter((post) => post !== featured) : pages;

  return (
    <main className="site-container blog-home">
      <StructuredData
        data={{
          "@context": "https://schema.org",
          "@type": "Blog",
          name: copy("The OpenShip blog"),
          description: copy(description),
          url: SITE_URL + localizedHref("/blog", locale),
          inLanguage: locale,
          publisher: { "@id": SITE_URL + "/#organization" },
          blogPost: pages.map((page) => blogPosting(page, locale)),
        }}
      />
      <header className="blog-header">
        <h1>{copy("The OpenShip blog")}</h1>
        <div className="blog-links">
          <Link href="/docs/cloud">
            <Icon name="book" size={16} aria-hidden="true" />
            {copy("Cloud guides")}
          </Link>
          <a href={localizedHref("/blog/rss.xml", locale)}>
            {copy("Follow via RSS ")}
            <Icon name="arrow-up-right" size={15} aria-hidden="true" />
          </a>
        </div>
      </header>
      {featured && <PostCard post={featured} locale={locale} featured />}
      <div className="blog-tools">
        <nav aria-label={copy("Categories")}>
          {categories.map((key) => {
            const url = new URLSearchParams();
            if (key !== "All") url.set("category", key.toLowerCase());
            if (query) url.set("q", query);
            return (
              <Link
                key={key}
                href={url.size ? `/blog?${url}` : "/blog"}
                scroll={false}
                prefetch={false}
                aria-current={key === current ? "page" : undefined}
              >
                {copy(key === "Guide" ? "Guides" : key)}
              </Link>
            );
          })}
        </nav>
        <form role="search" action={localizedHref("/blog", locale)} method="get">
          {current !== "All" && (
            <input type="hidden" name="category" value={current.toLowerCase()} />
          )}
          <button type="submit" aria-label={copy("Search")}>
            <Icon name="search" size={17} aria-hidden="true" />
          </button>
          <input
            key={query}
            type="search"
            name="q"
            maxLength={100}
            defaultValue={query}
            placeholder={copy("Search articles")}
            aria-label={copy("Search articles")}
          />
        </form>
      </div>
      {rest.length > 0 && (
        <div className="post-grid">
          {rest.map((post) => (
            <PostCard key={post.url} post={post} locale={locale} />
          ))}
        </div>
      )}
      {!pages.length && (
        <p className="blog-empty">
          {copy("No articles found. Try another search.")}{" "}
          <Link href="/blog">{copy("All posts")}</Link>
        </p>
      )}
    </main>
  );
}
