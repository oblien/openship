import { localizedMetadata } from "@/i18n/metadata";

import type { Metadata, ResolvingMetadata } from "next";
import { inheritSocialImages } from "@/lib/social-metadata";
import { Navbar } from "@/components/landing";
import HomeContent from "./_components/home/HomeContent";

const TITLE = "OpenShip Mail";
const DESCRIPTION =
  "Send email from your app with the OpenShip Sending API, host mailboxes on OpenShip Cloud, shared or on a dedicated VM, or run mail on your own server. Paid Cloud plans include mailboxes and sending.";

const metadata: Metadata = {
  title: "OpenShip Mail: Sending API and hosted mailboxes",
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
  name: "OpenShip Mail",
  serviceType: "Email Hosting",
  provider: {
    "@type": "Organization",
    name: "OpenShip",
    url: "https://openship.io",
  },
  description: DESCRIPTION,
  url: "https://openship.io/email",
  areaServed: "Worldwide",
  audience: {
    "@type": "Audience",
    audienceType: "Developers, SaaS teams, agencies",
  },
};

const breadcrumbLd = {
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: [
    { "@type": "ListItem", position: 1, name: "Home", item: "https://openship.io" },
    { "@type": "ListItem", position: 2, name: "Mail", item: "https://openship.io/email" },
  ],
};

export default function MailLandingPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(serviceLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbLd) }}
      />
      <Navbar />
      <HomeContent />
    </>
  );
}
