import type { Metadata, ResolvingMetadata } from "next";
import Image from "next/image";
import { getLocale } from "next-intl/server";
import { Icon } from "@repo/ui/icons";
import { Footer, Navbar } from "@/components/landing";
import { ServiceBranches } from "@/components/landing/service-branches";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { ProductQuestions } from "@/components/marketing/product-overview";
import { ServiceLabel } from "@/components/marketing/service-label";
import { StructuredData } from "@/components/marketing/structured-data";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { CLOUD_SETUP_GUIDE, CLOUD_TITLE, deploymentDestinations } from "@/lib/cloud-providers";
import { getFeature } from "@/lib/features";
import { CLOUD_DESCRIPTION, CLOUD_QUESTIONS } from "@/lib/product";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import "./providers.css";

const path = "/cloud-providers";
const preview = { title: `${CLOUD_TITLE} — OpenShip`, description: CLOUD_DESCRIPTION };

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  return localizedMetadata(
    await inheritSocialImages(
      {
        title: CLOUD_TITLE,
        description: CLOUD_DESCRIPTION,
        alternates: { canonical: path },
        openGraph: { ...preview, url: path, type: "website" },
        twitter: { ...preview, card: "summary_large_image" },
      },
      parent,
    ),
  );
}

export default async function CloudProvidersPage() {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  const url = SITE_URL + localizedHref(path, locale);
  const destinations = deploymentDestinations(copy);

  return (
    <>
      <StructuredData
        data={{
          "@context": "https://schema.org",
          "@type": "CollectionPage",
          url,
          inLanguage: locale,
          name: copy(CLOUD_TITLE),
          description: copy(CLOUD_DESCRIPTION),
          isPartOf: { "@id": `${SITE_URL}/#website` },
          mainEntity: {
            "@type": "ItemList",
            name: copy("Cloud providers"),
            itemListElement: destinations.map(({ id, name, summary }, index) => ({
              "@type": "ListItem",
              position: index + 1,
              name,
              description: summary,
              url: `${url}#${id}`,
            })),
          },
        }}
      />
      <Navbar />
      <main className="marketing-page">
        <div className="site-container providers">
          <header className="providers-intro">
            <p className="marketing-eyebrow">{copy("Cloud providers")}</p>
            <h1>
              {copy.rich("Deploy to <em>your cloud.</em>", { em: (text) => <em>{text}</em> })}
            </h1>
            <p>{copy(CLOUD_DESCRIPTION)}</p>
            <div className="providers-actions">
              <Link href={CLOUD_SETUP_GUIDE} className="th-btn rounded-full px-6 py-3 text-[14px]">
                {copy("Connect an account")} <Icon name="arrow-right" size={16} />
              </Link>
              <Link href="/docs/cloud/hosting-options" className="marketing-text-link">
                {copy("Cloud guides")} <Icon name="book" size={16} />
              </Link>
              <Link href="/features/cloud-imports" className="marketing-text-link">
                {copy("Explore imports")} <Icon name="arrow-right" size={16} />
              </Link>
            </div>
          </header>

          <nav className="provider-map" aria-label={copy("Cloud providers")}>
            <span className="provider-hub" aria-hidden="true" />
            <ServiceBranches count={destinations.length} />
            <ul>
              {destinations.map(({ id, shortName, logo }) => (
                <li key={id}>
                  <a href={`#${id}`} data-provider={id}>
                    <span>
                      <Image src={logo} alt="" width={52} height={52} unoptimized />
                    </span>
                    <bdi>{shortName}</bdi>
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          {destinations.map(
            ({ id, name, logo, summary, setup, guide, runtime, resources, feature }) => {
              const related = getFeature(feature);
              return (
                <article
                  className="provider-profile"
                  data-provider={id}
                  id={id}
                  key={id}
                  aria-labelledby={`${id}-title`}
                >
                  <div>
                    <h2 id={`${id}-title`}>
                      <Image src={logo} width={46} height={46} alt="" unoptimized />
                      <bdi>{name}</bdi>
                    </h2>
                    <p>{summary}</p>
                    <p>{setup}</p>
                    <div className="providers-actions">
                      <Link href={guide} className="marketing-text-link">
                        {copy("Read the guide")} <Icon name="arrow-up-right" size={16} />
                      </Link>
                      {related && (
                        <Link href={`/features/${related.slug}`} className="marketing-text-link">
                          {copy(related.title)} <Icon name="arrow-right" size={16} />
                        </Link>
                      )}
                    </div>
                  </div>
                  <figure>
                    <figcaption>{copy("Example stack")}</figcaption>
                    <ul dir="ltr">
                      {[runtime, ...resources].map((service) => (
                        <li key={service.name}>
                          <ServiceLabel service={service} />
                        </li>
                      ))}
                    </ul>
                  </figure>
                </article>
              );
            },
          )}
          <div className="product-answers">
            <ProductQuestions title="Common questions" questions={CLOUD_QUESTIONS} description="" />
          </div>
        </div>
        <MarketingCta />
      </main>
      <Footer />
    </>
  );
}
