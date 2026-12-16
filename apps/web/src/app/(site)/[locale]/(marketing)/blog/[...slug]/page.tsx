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
import ResourceWriterSidebar from "@/components/resources/writer-sidebar";

type Params = Promise<{ slug: string[] }>;

function calculateReadingTime(content: string): number {
  return Math.max(1, Math.ceil(content.split(/\s+/).length / 200));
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
  const readingTime = calculateReadingTime(content);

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
    <main className="res-post">
      <StructuredData data={articleStructuredData} />
      <BreadcrumbData
        locale={locale}
        items={[
          [copy("Home"), "/"],
          [copy("Blog"), "/blog"],
          [page.data.title, page.url],
        ]}
      />

      <div className="res-post-inner">
        <div className="rp-body-wrap">
          <div className="rp-left-col">
            <ResourceShareSidebar />
          </div>

          <div className="rp-center-col">
            <Link href="/blog" className="rp-back">
              <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M15 19l-7-7 7-7"
                />
              </svg>
              {copy("All posts")}
            </Link>

            <header>
              {page.data.category && (
                <span className="rp-category">{copy(page.data.category)}</span>
              )}
              <h1 className="rp-title">{copy(page.data.title)}</h1>
              {page.data.description && <p className="rp-desc">{copy(page.data.description)}</p>}
              <div className="rp-meta">
                <div className="rp-meta-avatar" aria-hidden="true">
                  {(page.data.author || "O")[0].toUpperCase()}
                </div>
                <div className="rp-meta-text">
                  <span className="rp-author-name">{page.data.author || "OpenShip Team"}</span>
                  <span className="rp-meta-row">
                    {page.data.date && (
                      <time dateTime={page.data.date}>
                        {blogDate(page.data.date, locale, "long")}
                      </time>
                    )}
                    <span className="rp-dot" aria-hidden="true" />
                    <span>
                      {copy(readingTime)} {copy(" min read")}
                    </span>
                  </span>
                </div>
              </div>
            </header>

            <article className="rp-body">
              <MDXContent
                components={{
                  a: ({ href, ...props }) =>
                    href ? <Link href={href} {...props} /> : <a {...props} />,
                }}
              />
            </article>
          </div>

          <div className="rp-right-col">
            <ResourceWriterSidebar authorName={page.data.author} />
          </div>
        </div>

        {related.length > 0 && (
          <section className="rp-related">
            <span className="rp-related-label">{copy("Related articles")}</span>
            <div className="rp-related-grid">
              {related.map((post) => (
                <Link key={post.url} href={post.url} className="rp-related-card">
                  <span className="rp-related-cat">{copy(post.data.category || "Post")}</span>
                  <h2 className="rp-related-title">{copy(post.data.title)}</h2>
                  {post.data.description && (
                    <p className="rp-related-desc">{copy(post.data.description)}</p>
                  )}
                  <div className="rp-related-foot">
                    <div className="rp-related-foot-avatar" aria-hidden="true">
                      {(post.data.author || "O")[0].toUpperCase()}
                    </div>
                    <span>{post.data.author || "OpenShip Team"}</span>
                    {post.data.date && (
                      <>
                        <span className="rp-related-dot" aria-hidden="true" />
                        <time dateTime={post.data.date}>{blogDate(post.data.date, locale)}</time>
                      </>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

export function generateStaticParams({ params }: { params: { locale: string } }) {
  return blogSource.getPages(params.locale).map((page) => ({ slug: page.slugs }));
}
