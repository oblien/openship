import { BreadcrumbData, StructuredData } from "@/components/marketing/structured-data";
import { localizedHref } from "@/i18n/routing";
import { SITE_URL } from "@/lib/sitemap-builder";
import type { Copy } from "@/i18n/copy";
import { getLocale } from "next-intl/server";
import { localizedMetadata } from "@/i18n/metadata";

import { getCopy } from "@/i18n/copy-server";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import {
  CURRENCY_LD,
  cloudPlanSummary,
  getCloudPricing,
  priceLd,
  type CloudPricing,
} from "@/lib/pricing";
import { faq } from "./_data";

export const revalidate = 60;
const DESCRIPTION =
  "Compare OpenShip plans to manage your own VPS, deploy apps on managed cloud servers at a fixed renewal rate, or send and receive email on your domain.";
const pageMetadata: Metadata = {
  title: "Pricing",
  description: DESCRIPTION,
  alternates: { canonical: "/pricing" },
  openGraph: {
    title: "Pricing - OpenShip",
    description: DESCRIPTION,
    url: "/pricing",
    type: "website",
  },
  twitter: { card: "summary_large_image", title: "Pricing - OpenShip", description: DESCRIPTION },
};

function buildLd(pricing: CloudPricing, copy: Copy, url: string) {
  const offers = pricing.tiers.map((plan) => ({
    "@type": "Offer",
    name: `OpenShip Cloud ${plan.name}`,
    description: cloudPlanSummary(plan, copy),
    price: priceLd(plan.price.monthly),
    priceCurrency: CURRENCY_LD,
    url,
    priceSpecification: {
      "@type": "UnitPriceSpecification",
      price: priceLd(plan.price.monthly),
      priceCurrency: CURRENCY_LD,
      billingDuration: 1,
      billingIncrement: 1,
      unitCode: "MON",
    },
  }));
  return [
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faq(pricing, copy).map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: item.a },
      })),
    },
    {
      "@context": "https://schema.org",
      "@type": "Product",
      name: "OpenShip Cloud",
      description: copy(DESCRIPTION),
      brand: { "@type": "Brand", name: "OpenShip" },
      category: "Software / Developer Tools",
      ...(offers.length
        ? {
            offers: {
              "@type": "AggregateOffer",
              priceCurrency: CURRENCY_LD,
              lowPrice: priceLd(Math.min(...pricing.tiers.map((plan) => plan.price.monthly))),
              highPrice: priceLd(Math.max(0, ...pricing.tiers.map((plan) => plan.price.monthly))),
              offerCount: offers.length,
              url,
              offers,
            },
          }
        : {}),
    },
  ];
}

export default async function PricingLayout({ children }: { children: ReactNode }) {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  const pricing = await getCloudPricing(locale);
  const url = SITE_URL + localizedHref("/pricing", locale);
  return (
    <>
      {buildLd(pricing, copy, url).map((data) => (
        <StructuredData key={data["@type"]} data={data} />
      ))}
      <BreadcrumbData
        locale={locale}
        items={[
          [copy("Home"), "/"],
          [copy("Pricing"), "/pricing"],
        ]}
      />
      {children}
    </>
  );
}

export async function generateMetadata() {
  const copy = await getCopy();
  const description = copy(DESCRIPTION);
  return localizedMetadata({
    ...pageMetadata,
    description,
    openGraph: { ...pageMetadata.openGraph, description },
    twitter: { ...pageMetadata.twitter, description },
  });
}
