import type { Metadata, ResolvingMetadata } from "next";
import { getLocale } from "next-intl/server";
import type { AppLocale } from "@repo/core/locale";
import { Icon } from "@repo/ui/icons";
import { Navbar, Footer } from "@/components/landing";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { ComparisonCards, ComparisonMark } from "@/components/marketing/comparison-cards";
import { StructuredData } from "@/components/marketing/structured-data";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { COMPARISONS, COMPARISON_GROUPS, comparisonName } from "@/lib/comparisons";
import { SELF_HOSTED_COMPARISON_PATH, SELF_HOSTED_LABELS } from "@/lib/self-hosted-comparison";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import { FeaturedComparisons } from "./featured-comparisons";
import "./directory.css";

const groups = COMPARISON_GROUPS.map((group) => ({
  ...group,
  items: COMPARISONS.filter((item) => item.group === group.id),
}));

const title = "Compare OpenShip with other deployment platforms";
const description =
  "Compare OpenShip with Vercel, Railway, Coolify and more. Explore hosting models, tradeoffs and migration guides for your next deployment platform.";

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  return localizedMetadata(
    await inheritSocialImages(
      {
        title,
        description,
        alternates: { canonical: "/compare" },
        openGraph: { title, description, url: "/compare", type: "website" },
        twitter: { title, description, card: "summary_large_image" },
      },
      parent,
    ),
  );
}

export default async function ComparePage() {
  const copy = await getCopy();
  const locale = (await getLocale()) as AppLocale;
  return (
    <>
      <Navbar />
      <main className="marketing-page compare-page">
        <StructuredData
          data={{
            "@context": "https://schema.org",
            "@type": "ItemList",
            name: copy(title),
            itemListElement: groups
              .flatMap((group) => group.items)
              .map((item, index) => ({
                "@type": "ListItem",
                position: index + 1,
                name: copy("OpenShip vs {name}", { name: comparisonName(item, copy) }),
                url: SITE_URL + localizedHref(`/compare/${item.slug}`, locale),
              })),
          }}
        />
        <div className="site-container compare-index">
          <header className="compare-heading">
            <h1>{copy("Compare platforms")}</h1>
            <p>{copy("See how OpenShip compares on cost, hosting and built-in services.")}</p>
          </header>
          <FeaturedComparisons />
          <section id="platforms" aria-labelledby="platforms-title" className="compare-directory">
            <header>
              <h2 id="platforms-title">{copy("All comparisons")}</h2>
              <Link href="/migrate" className="marketing-text-link">
                {copy("Explore migration guides")}
                <Icon name="arrow-right" size={16} aria-hidden="true" />
              </Link>
            </header>
            <div className="compare-groups">
              {groups.map((group) => (
                <section key={group.id} id={group.id} aria-labelledby={`${group.id}-title`}>
                  <h3 id={`${group.id}-title`}>{copy(group.title)}</h3>
                  <ComparisonCards items={group.items} />
                  {group.id === "self-hosted" && (
                    <Link className="compare-matrix-link" href={SELF_HOSTED_COMPARISON_PATH}>
                      <span className="compare-stack" aria-hidden="true">
                        {group.items.map((item) => (
                          <ComparisonMark key={item.slug} comparison={item} />
                        ))}
                      </span>
                      {copy(SELF_HOSTED_LABELS.linkLabel)}
                      <Icon name="arrow-up-right" size={20} aria-hidden="true" />
                    </Link>
                  )}
                </section>
              ))}
            </div>
          </section>
        </div>
        <MarketingCta />
      </main>
      <Footer />
    </>
  );
}
