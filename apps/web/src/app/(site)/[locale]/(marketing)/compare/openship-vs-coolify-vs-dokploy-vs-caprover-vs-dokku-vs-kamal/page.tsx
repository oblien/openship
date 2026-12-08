import type { Metadata, ResolvingMetadata } from "next";
import { getLocale } from "next-intl/server";
import type { AppLocale } from "@repo/core/locale";
import { ArrowUpRight } from "lucide-react";
import { Navbar, Footer } from "@/components/landing";
import { MarketingIntro } from "@/components/marketing/marketing-intro";
import { MarketingSection } from "@/components/marketing/marketing-section";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { StructuredData } from "@/components/marketing/structured-data";
import { getCopy } from "@/i18n/copy-server";
import type { Copy } from "@/i18n/copy";
import { Link } from "@/i18n/Link";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import {
  MARK_LABELS,
  MARK_SYMBOLS,
  SELF_HOSTED_COMPARISON_PATH,
  SELF_HOSTED_COMPARISON_REVIEWED_AT,
  SELF_HOSTED_CORRECTIONS,
  SELF_HOSTED_CORRECTIONS_URL,
  SELF_HOSTED_DESCRIPTION,
  SELF_HOSTED_DISCLOSURE,
  SELF_HOSTED_FAQ,
  SELF_HOSTED_FEATURE_GROUPS,
  SELF_HOSTED_HOSTED_NOTE,
  SELF_HOSTED_HOSTED_OPTIONS,
  SELF_HOSTED_LABELS as LABELS,
  SELF_HOSTED_LIMITS,
  SELF_HOSTED_PICKS,
  SELF_HOSTED_PROFILES,
  SELF_HOSTED_SOURCES,
  SELF_HOSTED_STRENGTHS,
  SELF_HOSTED_SUMMARY,
  SELF_HOSTED_TITLE,
  SELF_HOSTED_TOOLS,
  type Cell,
} from "@/lib/self-hosted-comparison";

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const copy = await getCopy();
  const description = copy(SELF_HOSTED_DESCRIPTION);
  return localizedMetadata(
    await inheritSocialImages(
      {
        title: { absolute: SELF_HOSTED_TITLE },
        description,
        alternates: { canonical: SELF_HOSTED_COMPARISON_PATH },
        openGraph: {
          title: SELF_HOSTED_TITLE,
          description,
          url: SELF_HOSTED_COMPARISON_PATH,
          type: "article",
        },
        twitter: { card: "summary_large_image", title: SELF_HOSTED_TITLE, description },
      },
      parent,
    ),
  );
}

function CellContent({ cell, copy }: { cell: Cell; copy: Copy }) {
  const note = cell.note && (cell.raw ? cell.note : copy(cell.note));
  if (cell.mark === "text") return <bdi>{note}</bdi>;
  if (cell.mark === "undocumented")
    return <span className="compare-undocumented">{copy(MARK_LABELS.undocumented)}</span>;
  return (
    <>
      <span className="compare-mark" role="img" aria-label={copy(MARK_LABELS[cell.mark])}>
        {MARK_SYMBOLS[cell.mark]}
      </span>
      {note && <> {note}</>}
    </>
  );
}

export default async function SelfHostedComparisonPage() {
  const copy = await getCopy();
  const locale = (await getLocale()) as AppLocale;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(
    new Date(SELF_HOSTED_COMPARISON_REVIEWED_AT),
  );
  return (
    <>
      <Navbar />
      <main className="marketing-page compare-page compare-multi">
        <StructuredData
          data={{
            "@context": "https://schema.org",
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: copy("Compare"),
                item: SITE_URL + localizedHref("/compare", locale),
              },
              {
                "@type": "ListItem",
                position: 2,
                name: SELF_HOSTED_TITLE,
                item: SITE_URL + localizedHref(SELF_HOSTED_COMPARISON_PATH, locale),
              },
            ],
          }}
        />
        <StructuredData
          data={{
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: SELF_HOSTED_FAQ.map((item) => ({
              "@type": "Question",
              name: copy(item.question),
              acceptedAnswer: { "@type": "Answer", text: copy(item.answer) },
            })),
          }}
        />
        <MarketingIntro
          eyebrow={
            <Link href="/compare" className="compare-back">
              {copy("All comparisons")}
            </Link>
          }
          title={<bdi>{SELF_HOSTED_TITLE}</bdi>}
          description={copy(SELF_HOSTED_DESCRIPTION)}
        >
          <p className="compare-disclosure">
            <strong>{copy(LABELS.lastVerified, { date })}</strong> {copy(SELF_HOSTED_DISCLOSURE)}{" "}
            <a href={SELF_HOSTED_CORRECTIONS_URL} target="_blank" rel="noopener noreferrer">
              {copy(LABELS.report)}
            </a>
          </p>
        </MarketingIntro>
        <div className="site-container marketing-content">
          <MarketingSection id="summary" title={copy(LABELS.summary)}>
            <div className="compare-prose">
              <p>{copy(SELF_HOSTED_SUMMARY.lead)}</p>
              <ul>
                {SELF_HOSTED_SUMMARY.points.map((point) => (
                  <li key={point}>{copy(point)}</li>
                ))}
              </ul>
              <p>{copy(SELF_HOSTED_SUMMARY.closing)}</p>
            </div>
          </MarketingSection>
          <MarketingSection id="pick" title={copy(LABELS.pick)}>
            <ul className="compare-prose compare-picks">
              {SELF_HOSTED_PICKS.map((item) => (
                <li key={item.tool}>
                  <strong>
                    <bdi>{item.tool}</bdi>:
                  </strong>{" "}
                  {copy(item.text)}
                </li>
              ))}
            </ul>
          </MarketingSection>
          <MarketingSection id="features" title={copy(LABELS.features)}>
            <p className="compare-note compare-legend">{copy(LABELS.legend)}</p>
            <div
              className="compare-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={copy(LABELS.features)}
            >
              <table className="compare-matrix">
                <caption className="sr-only">{SELF_HOSTED_TITLE}</caption>
                <thead>
                  <tr>
                    <th scope="col">{copy(LABELS.feature)}</th>
                    {SELF_HOSTED_TOOLS.map((tool) => (
                      <th scope="col" key={tool}>
                        <bdi>{tool}</bdi>
                      </th>
                    ))}
                  </tr>
                </thead>
                {SELF_HOSTED_FEATURE_GROUPS.map((group) => (
                  <tbody key={group.title}>
                    <tr className="compare-matrix-group">
                      <th scope="colgroup" colSpan={SELF_HOSTED_TOOLS.length + 1}>
                        {copy(group.title)}
                      </th>
                    </tr>
                    {group.rows.map((row) => (
                      <tr key={row.label}>
                        <th scope="row">{copy(row.label)}</th>
                        {row.cells.map((cell, index) => (
                          <td key={SELF_HOSTED_TOOLS[index]}>
                            <CellContent cell={cell} copy={copy} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
            <p className="compare-note">{copy(LABELS.starsDate, { date })}</p>
          </MarketingSection>
          <MarketingSection
            id="hosted"
            title={copy(LABELS.hosted)}
            description={copy(LABELS.hostedDescription, { date })}
          >
            <div className="compare-table-wrap" tabIndex={0} role="region" aria-label={copy(LABELS.hosted)}>
              <table className="compare-matrix compare-hosted">
                <thead>
                  <tr>
                    <th scope="col">{copy(LABELS.option)}</th>
                    <th scope="col">{copy(LABELS.what)}</th>
                    <th scope="col">{copy(LABELS.price)}</th>
                  </tr>
                </thead>
                <tbody>
                  {SELF_HOSTED_HOSTED_OPTIONS.map((item) => (
                    <tr key={item.option}>
                      <th scope="row">
                        <bdi>{item.option}</bdi>
                      </th>
                      <td>{copy(item.what)}</td>
                      <td>
                        <bdi>{copy(item.price)}</bdi>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="compare-note">{copy(SELF_HOSTED_HOSTED_NOTE)}</p>
          </MarketingSection>
          <MarketingSection id="stronger" title={copy(LABELS.stronger)}>
            <ul className="compare-prose">
              {SELF_HOSTED_STRENGTHS.map((item) => (
                <li key={item.topic}>
                  <strong>{copy(item.topic)}:</strong>{" "}
                  {item.points.map((point) => copy(point)).join(" ")}
                </li>
              ))}
            </ul>
          </MarketingSection>
          <MarketingSection id="limits" title={copy(LABELS.limits)}>
            <ul className="compare-prose">
              {SELF_HOSTED_LIMITS.map((item) => (
                <li key={item}>{copy(item)}</li>
              ))}
            </ul>
          </MarketingSection>
          <MarketingSection id="profiles" title={copy(LABELS.profiles)}>
            <div className="compare-prose">
              {SELF_HOSTED_PROFILES.map((item) => (
                <p key={item.tool}>
                  <strong>
                    <bdi>{item.tool}</bdi>:
                  </strong>{" "}
                  {copy(item.text)}
                </p>
              ))}
            </div>
          </MarketingSection>
          <MarketingSection id="faq" title={copy(LABELS.faq)}>
            <div className="compare-prose">
              {SELF_HOSTED_FAQ.map((item) => (
                <div key={item.question}>
                  <h3>{copy(item.question)}</h3>
                  <p>{copy(item.answer)}</p>
                </div>
              ))}
            </div>
          </MarketingSection>
          <MarketingSection id="corrections" title={copy(LABELS.corrections)}>
            <p className="compare-prose">
              {copy(SELF_HOSTED_CORRECTIONS)}{" "}
              <a href={SELF_HOSTED_CORRECTIONS_URL} target="_blank" rel="noopener noreferrer">
                {copy(LABELS.report)}
              </a>
            </p>
          </MarketingSection>
          <MarketingSection
            id="sources"
            title={copy(LABELS.sources)}
            description={copy(LABELS.sourcesDescription)}
          >
            <div className="compare-sources compare-source-groups">
              {SELF_HOSTED_SOURCES.map((group) => (
                <div key={group.tool}>
                  <h3>
                    <bdi>{group.tool}</bdi>
                  </h3>
                  <ul>
                    {group.links.map((href) => (
                      <li key={href}>
                        <a href={href} target="_blank" rel="noopener noreferrer" dir="ltr">
                          {href.replace(/^https:\/\//, "")}
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </MarketingSection>
        </div>
        <MarketingCta />
      </main>
      <Footer />
    </>
  );
}
