import type { Metadata, ResolvingMetadata } from "next";
import Image from "next/image";
import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { CLOUD_DASHBOARD_URL, type AppLocale } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { Footer, Navbar } from "@/components/landing";
import { DeploymentDiagram } from "@/components/landing/deployment-diagram";
import { IllustratedLink } from "@/components/marketing/illustrated-link";
import { ProductQuestions } from "@/components/marketing/product-overview";
import { MarketingCta } from "@/components/marketing/marketing-cta";
import { BreadcrumbData, StructuredData } from "@/components/marketing/structured-data";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { localizedMetadata } from "@/i18n/metadata";
import { localizedHref } from "@/i18n/routing";
import {
  DEPLOYMENT_DESTINATIONS,
  getProvider,
  providerPath,
  providerSlug,
} from "@/lib/cloud-providers";
import { getFeature } from "@/lib/features";
import { PROVIDER_QUESTIONS } from "@/lib/product";
import { SELF_HOST_CTA_HREF } from "@/lib/self-host-link";
import { SITE_URL } from "@/lib/sitemap-builder";
import { inheritSocialImages } from "@/lib/social-metadata";
import { ProviderMap } from "../provider-map";
import "../providers.css";

type Props = { params: Promise<{ provider: string }> };
export const dynamicParams = false;

export function generateStaticParams() {
  return DEPLOYMENT_DESTINATIONS.map(({ id }) => ({ provider: providerSlug(id) }));
}

export async function generateMetadata(
  { params }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const provider = getProvider((await params).provider);
  if (!provider) notFound();
  const url = providerPath(provider.id);
  const preview = { title: `${provider.headline} — OpenShip`, description: provider.summary };
  return localizedMetadata(
    await inheritSocialImages(
      {
        title: provider.headline,
        description: provider.summary,
        alternates: { canonical: url },
        openGraph: { ...preview, url, type: "website" },
        twitter: { ...preview, card: "summary_large_image" },
      },
      parent,
    ),
  );
}

export default async function ProviderPage({ params }: Props) {
  const [{ provider: slug }, copy, locale] = await Promise.all([params, getCopy(), getLocale()]);
  const provider = getProvider(slug);
  if (!provider) notFound();
  const { id, logo, headline, summary, setup, guide, highlights, resources } = provider;
  const name = copy(provider.name);
  const path = providerPath(id);
  const selfHost = id === "cloudflare" || id === "servers";

  return (
    <>
      <Navbar />
      <main className="marketing-page">
        <BreadcrumbData
          locale={locale as AppLocale}
          items={[
            [copy("Cloud providers"), "/cloud-providers"],
            [name, path],
          ]}
        />
        <StructuredData
          data={{
            "@context": "https://schema.org",
            "@type": "WebPage",
            name: copy(headline),
            description: copy(summary),
            url: SITE_URL + localizedHref(path, locale),
            inLanguage: locale,
            isPartOf: { "@id": `${SITE_URL}/#website` },
          }}
        />
        <div className="site-container providers provider-detail">
          <Link href={`/cloud-providers#${id}`} className="marketing-text-link provider-back">
            <Icon name="arrow-left" size={16} aria-hidden="true" /> {copy("Cloud providers")}
          </Link>
          <header className="provider-lead" data-provider={id}>
            <div>
              <p className="provider-brand">
                <Image src={logo} width={42} height={42} alt="" unoptimized />
                <bdi>{name}</bdi>
              </p>
              <h1>{copy(headline)}</h1>
              <p>{copy(summary)}</p>
              <p>{copy(setup)}</p>
              <div className="providers-actions">
                <Link
                  href={
                    selfHost
                      ? SELF_HOST_CTA_HREF
                      : new URL(`/providers/${id}`, CLOUD_DASHBOARD_URL).href
                  }
                  className="th-btn rounded-full px-6 py-3 text-[14px]"
                >
                  {selfHost ? copy("Self-host for free") : copy("Connect an account")}
                  <Icon name="arrow-right" size={16} aria-hidden="true" />
                </Link>
                <Link href={guide} className="marketing-text-link">
                  {copy("Read the guide")}{" "}
                  <Icon name="arrow-up-right" size={16} aria-hidden="true" />
                </Link>
              </div>
            </div>
            <figure className="provider-demo" aria-label={copy("Example stack")}>
              <DeploymentDiagram
                runtime={
                  id === "servers"
                    ? {
                        name: "Docker Compose",
                        detail: "compose.yaml",
                        icon: "/app-logos/docker.svg",
                      }
                    : provider.runtime
                }
                resources={resources}
              />
            </figure>
          </header>
          <div className="provider-benefits">
            {highlights.map(({ title, description, feature }) => {
              const related = getFeature(feature);
              return (
                related && (
                  <IllustratedLink
                    key={feature}
                    href={`/features/${feature}`}
                    illustration={related.illustration}
                    title={title}
                    description={description}
                    heading="h2"
                  />
                )
              );
            })}
          </div>
          <div className="product-answers">
            <ProductQuestions
              title="Common questions"
              questions={PROVIDER_QUESTIONS[id]}
              description=""
            />
          </div>
          <ProviderMap current={id} />
        </div>
        <MarketingCta />
      </main>
      <Footer />
    </>
  );
}
