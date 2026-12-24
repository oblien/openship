import { BreadcrumbData, StructuredData } from "@/components/marketing/structured-data";
import { localizedHref } from "@/i18n/routing";
import { getLocale } from "next-intl/server";
import { localizedMetadata } from "@/i18n/metadata";

import { getCopy } from "@/i18n/copy-server";
import { reportCaughtError } from "@repo/core/diagnostics";
import { blogSource } from "@/lib/source";
import { blogDate, blogAlternates, blogPosting, blogPosts } from "@/lib/blog";
import { SITE_URL } from "@/lib/sitemap-builder";
import { notFound } from "next/navigation";
import { Link } from "@/i18n/Link";
import type { Metadata, ResolvingMetadata } from "next";
import { inheritSocialImages } from "@/lib/social-metadata";
import ResourceShareSidebar from "@/components/resources/share-sidebar";
import { Icon } from "@repo/ui/icons";
import { PostScreenshot, PostCard } from "../post-card";

type Params = Promise<{ slug: string[] }>;

function calculateReadingTime(content: string, locale: string) {
  const words = new Intl.Segmenter(locale, { granularity: "word" }).segment(content);
  let count = 0;
  for (const segment of words) if (segment.isWordLike) count++;
  return Math.max(1, Math.ceil(count / 200));
}

export async function generateMetadata(
  { params }: { params: Params },
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const { slug } = await params;
  const locale = await getLocale();
  const page = blogSource.getPage(slug, locale);
  if (!page) return {};

  const title = page.data.title;
  const socialTitle = `${title} – OpenShip Blog`;
  const description = page.data.description ?? "An article from the OpenShip team.";

  const metadata: Metadata = {
    title,
    description,
    openGraph: {
      title: socialTitle,
      description,
      url: `${SITE_URL}${localizedHref(page.url, locale)}`,
      siteName: "OpenShip",
      type: "article",
      publishedTime: page.data.date,
      authors: [page.data.author || "OpenShip Team"],
    },
    twitter: {
      card: "summary_large_image",
      title: socialTitle,
      description,
    },
    alternates: blogAlternates(page.url, locale),
  };
  return localizedMetadata(await inheritSocialImages(metadata, parent));
}

export default async function BlogPostPage({ params }: { params: Params }) {
  const copy = await getCopy();
  const locale = await getLocale();

  const { slug } = await params;
  const page = blogSource.getPage(slug, locale);
  if (!page) notFound();

  const MDXContent = page.data.body;
  const content = await page.data.getText("processed").catch((error) => {
    reportCaughtError(error, "web/app/(site)/blog/[...slug]/page");
    return page.data.title;
  });
  const readingTime = calculateReadingTime(content, locale);
  const headings = page.data.toc.filter(({ depth }) => depth === 2);

  const related = blogPosts(locale)
    .filter(
      (p) =>
        p.url !== page.url && p.data.category?.toLowerCase() === page.data.category?.toLowerCase(),
    )
    .slice(0, 3);

  const articleStructuredData = {
    "@context": "https://schema.org",
    ...blogPosting(page, locale),
  };

  return (
    <main className="site-container blog-post">
      <StructuredData data={articleStructuredData} />
      <BreadcrumbData
        locale={locale}
        items={[
          [copy("Home"), "/"],
          [copy("Blog"), "/blog"],
          [page.data.title, page.url],
        ]}
      />

      <Link href="/blog" className="post-back">
        <Icon name="arrow-left" size={16} aria-hidden="true" />
        {copy("All posts")}
      </Link>
      <header className="article-header">
        <div>
          {page.data.category && (
            <Link href={`/blog?category=${encodeURIComponent(page.data.category.toLowerCase())}`}>
              {copy(page.data.category)}
            </Link>
          )}
          <h1>{page.data.title}</h1>
          {page.data.description && <p>{page.data.description}</p>}
          <div className="post-byline">
            <span>{page.data.author || "OpenShip Team"}</span>
            {page.data.date && (
              <time dateTime={page.data.date}>{blogDate(page.data.date, locale, "long")}</time>
            )}
            <span>
              {readingTime}
              {copy(" min read")}
            </span>
          </div>
        </div>
        <PostScreenshot post={page} article />
      </header>
      <div className="article-layout">
        <aside>
          {headings.length > 1 && (
            <nav aria-label={copy("On this page")}>
              <h2>{copy("On this page")}</h2>
              {headings.map(({ url, title }) => (
                <a key={url} href={url}>
                  {title}
                </a>
              ))}
            </nav>
          )}
          <ResourceShareSidebar />
        </aside>
        <article className="rp-body">
          <MDXContent
            components={{
              a: ({ href, ...props }) =>
                href ? <Link href={href} {...props} /> : <a {...props} />,
            }}
          />
        </article>
      </div>
      {related.length > 0 && (
        <section className="post-related">
          <h2>{copy("Related articles")}</h2>
          <div className="post-grid">
            {related.map((post) => (
              <PostCard key={post.url} post={post} locale={locale} />
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

export function generateStaticParams({ params }: { params: { locale: string } }) {
  return blogSource.getPages(params.locale).map((page) => ({ slug: page.slugs }));
}
