import { localizedMetadata } from "@/i18n/metadata";
import type { Metadata, ResolvingMetadata } from "next";
import { getLocale } from "next-intl/server";
import { getCopy } from "@/i18n/copy-server";
import { localizedHref } from "@/i18n/routing";
import { SITE_URL } from "@/lib/sitemap-builder";
import { StructuredData } from "@/components/marketing/structured-data";
import { inheritSocialImages } from "@/lib/social-metadata";
import { Navbar } from "@/components/landing";
import HomeContent from "./_components/home/HomeContent";

const TITLE = "OpenShip Mail";
const DESCRIPTION =
  "Send email from your app with the OpenShip Sending API, host mailboxes on OpenShip Cloud, shared or on a dedicated VM, or run mail on your own server. Paid Cloud plans include mailboxes and sending.";

const metadata: Metadata = {
  title: { absolute: "OpenShip Mail: Sending API and hosted mailboxes" },
  description: DESCRIPTION,
  alternates: { canonical: "/email" },
  keywords: [
    "self-hosted email",
    "transactional email",
    "open source SMTP",
    "team email",
    "Resend alternative",
    "email sending API",
    "custom domain email",
    "self host mail server",
    "Mailgun alternative",
    "SendGrid alternative",
    "Postmark alternative",
  ],
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "/email",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
  },
};

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  return localizedMetadata(await inheritSocialImages(metadata, parent));
}

const serviceLd = {
  "@context": "https://schema.org",
  "@type": "Service",
  name: TITLE,
  serviceType: "Email Hosting",
  provider: {
    "@type": "Organization",
    name: "OpenShip",
    url: SITE_URL,
  },
  areaServed: "Worldwide",
  audience: {
    "@type": "Audience",
    audienceType: "Developers, SaaS teams, agencies",
  },
};

export default async function MailLandingPage() {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  const url = SITE_URL + localizedHref("/email", locale);
  const breadcrumbLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      {
        "@type": "ListItem",
        position: 1,
        name: copy("Home"),
        item: SITE_URL + localizedHref("/", locale),
      },
      { "@type": "ListItem", position: 2, name: copy("Mail"), item: url },
    ],
  };
  return (
    <>
      <StructuredData data={{ ...serviceLd, url, description: copy(DESCRIPTION) }} />
      <StructuredData data={breadcrumbLd} />
      <Navbar />
      <HomeContent />
    </>
  );
}
