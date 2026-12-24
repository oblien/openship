import type { Metadata, ResolvingMetadata } from "next";
import Image from "next/image";
import { getLocale } from "next-intl/server";
import { CLOUD_DASHBOARD_URL } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { Footer, Navbar } from "@/components/landing";
import { ProviderMap } from "./provider-map";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { ProductQuestions } from "@/components/marketing/product-overview";
import { ServiceLabel } from "@/components/marketing/service-label";
import { StructuredData } from "@/components/marketing/structured-data";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import { CLOUD_INTRO, CLOUD_TITLE, PROVIDER_DIRECTORY } from "@/lib/cloud-providers";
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
            itemListElement: PROVIDER_DIRECTORY.map(({ href, name, summary }, index) => ({
              "@type": "ListItem",
              position: index + 1,
              name: copy(name),
              description: copy(summary),
              url: SITE_URL + localizedHref(href, locale),
            })),
          },
        }}
      />
      <Navbar />
      <main className="marketing-page">
        <div className="site-container providers">
          <header className="providers-intro">
            <h1>
              {copy.rich("Deploy from Git. <em>Your cloud or ours.</em>", {
                em: (text) => <em>{text}</em>,
              })}
            </h1>
            <p>{copy(CLOUD_INTRO)}</p>
            <div className="providers-actions">
              <a
                href={new URL("/providers", CLOUD_DASHBOARD_URL).href}
                className="th-btn rounded-full px-6 py-3 text-[14px]"
              >
                {copy("Connect an account")}{" "}
                <Icon name="arrow-right" size={16} aria-hidden="true" />
              </a>
              <Link href="/features/cloud-imports" className="marketing-text-link">
                {copy("Explore imports")} <Icon name="arrow-right" size={16} aria-hidden="true" />
              </Link>
            </div>
          </header>
          <ProviderMap />

          <section className="provider-directory" aria-label={copy("Cloud providers")}>
            {PROVIDER_DIRECTORY.map(
              ({ id, name, logo, shortName, summary, href, guide, stack }) => (
                <article
                  className="provider-profile"
                  data-provider={id}
                  id={id}
                  key={id}
                  aria-labelledby={`${id}-title`}
                >
                  <h2 id={`${id}-title`}>
                    <Link href={href}>
                      <Image src={logo} width={46} height={46} alt="" unoptimized />
                      <bdi>{copy(name)}</bdi>
                    </Link>
                  </h2>
                  <p>{copy(summary)}</p>
                  <figure>
                    <figcaption>{copy("Example stack")}</figcaption>
                    <ul dir="ltr">
                      {stack.map((service) => (
                        <li key={service.name}>
                          <ServiceLabel service={service} />
                        </li>
                      ))}
                    </ul>
                  </figure>
                  <div className="providers-actions">
                    <Link href={href} className="th-btn rounded-full px-6 py-3 text-[14px]">
                      {id === "servers"
                        ? copy("Manage your own servers")
                        : copy("Explore {provider}", { provider: shortName })}
                      <Icon name="arrow-right" size={16} aria-hidden="true" />
                    </Link>
                    <Link href={guide} className="marketing-text-link">
                      {copy("Read the guide")}{" "}
                      <Icon name="arrow-up-right" size={16} aria-hidden="true" />
                    </Link>
                  </div>
                </article>
              ),
            )}
          </section>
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
