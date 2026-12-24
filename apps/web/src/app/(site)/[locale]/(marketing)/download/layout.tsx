import { BreadcrumbData, StructuredData } from "@/components/marketing/structured-data";
import { getLocale } from "next-intl/server";
import { getCopy } from "@/i18n/copy-server";
import { localizedHref } from "@/i18n/routing";
import { SITE_URL } from "@/lib/sitemap-builder";
import { localizedMetadata } from "@/i18n/metadata";

import type { Metadata } from "next";
import type { ReactNode } from "react";

const TITLE = "Download";
const DESCRIPTION =
  "Install OpenShip on macOS, Windows, Linux, or grab the CLI. Native desktop app and command-line - same backend, same deploys, your choice of surface.";

const pageMetadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/download" },
  keywords: [
    "openship download",
    "openship CLI",
    "openship desktop",
    "deploy CLI",
    "macOS deploy tool",
    "Windows deploy tool",
    "Linux deploy tool",
    "self host CLI",
  ],
  openGraph: {
    title: `${TITLE} - OpenShip`,
    description: DESCRIPTION,
    url: "/download",
    type: "website",
    siteName: "OpenShip",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: `${TITLE} - OpenShip`,
    description: DESCRIPTION,
  },
};

const softwareLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "OpenShip",
  applicationCategory: "DeveloperApplication",
  applicationSubCategory: "Deployment Platform",
  operatingSystem: "macOS, Windows, Linux",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  publisher: {
    "@type": "Organization",
    name: "OpenShip",
    url: SITE_URL,
  },
  license: "https://www.apache.org/licenses/LICENSE-2.0",
};

export default async function DownloadLayout({ children }: { children: ReactNode }) {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  const url = SITE_URL + localizedHref("/download", locale);
  return (
    <>
      <StructuredData
        data={{
          ...softwareLd,
          url,
          downloadUrl: url,
          description: copy(DESCRIPTION),
          inLanguage: locale,
        }}
      />
      <BreadcrumbData
        locale={locale}
        items={[
          [copy("Home"), "/"],
          [copy("Download"), "/download"],
        ]}
      />
      {children}
    </>
  );
}

export async function generateMetadata() {
  return localizedMetadata(pageMetadata);
}
