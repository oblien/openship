import { LocalBrowserCapture } from "@/components/local-browser-capture";
import { loadCatalog } from "@/i18n/catalogs";
import { clientMessages } from "@/i18n/client-messages";
import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";
import { routing, localizedHref } from "@/i18n/routing";
import "../../globals.css";

const SITE_URL = "https://openship.io";
const SITE_NAME = "OpenShip";
const TITLE_DEFAULT = "OpenShip - Open Source, Self-Hostable Deployment Platform";
const TITLE_TEMPLATE = "%s - OpenShip";
const DESCRIPTION =
  "Deploy anything, own everything. Self-hostable, AI-powered deployment platform with free SSL, unlimited domains, instant rollbacks, and CLI/MCP support. Open source and free to self-host, forever.";

const baseMetadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE_DEFAULT,
    template: TITLE_TEMPLATE,
  },
  description: DESCRIPTION,
  applicationName: SITE_NAME,
  generator: "Next.js",
  category: "technology",
  keywords: [
    "deployment platform",
    "self-hosted",
    "open source",
    "AI deployments",
    "Vercel alternative",
    "Heroku alternative",
    "Netlify alternative",
    "PaaS",
    "free SSL",
    "unlimited domains",
    "CLI deploy",
    "MCP server",
    "instant rollback",
    "git push deploy",
    "docker deploy",
    "self host",
    "VPS deploy",
    "Apache 2.0",
    "open source PaaS",
    "developer tools",
  ],
  authors: [{ name: SITE_NAME, url: SITE_URL }],
  creator: SITE_NAME,
  publisher: "Oblien LLC",
  formatDetection: {
    email: false,
    address: false,
    telephone: false,
  },
  icons: {
    icon: [
      { url: "/favicon.ico" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
    other: [
      { url: "/android-chrome-192x192.png", sizes: "192x192", type: "image/png" },
      { url: "/android-chrome-512x512.png", sizes: "512x512", type: "image/png" },
    ],
  },
  manifest: "/site.webmanifest",
  openGraph: {
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    siteName: SITE_NAME,
    title: TITLE_DEFAULT,
    description: DESCRIPTION,
  },
  twitter: {
    card: "summary_large_image",
    title: "OpenShip - Deploy Anything. Own Everything.",
    description:
      "Open source, self-hostable deployment platform with AI-powered builds and instant rollbacks.",
    creator: "@openship",
    site: "@openship",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1,
      "max-video-preview": -1,
    },
  },
  alternates: {
    canonical: "/",
    types: {
      "application/rss+xml": [{ url: "/blog/rss.xml", title: "OpenShip Blog" }],
    },
  },
  // verification: {
  //   google: "<google-site-verification-token>",
  //   yandex: "<yandex-verification-token>",
  //   other: { "msvalidate.01": "<bing-verification-token>" },
  // },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#0F0F0F" },
    { media: "(prefers-color-scheme: dark)", color: "#0F0F0F" },
  ],
  // Light-only marketing site. The one dark surface (webmail landing) opts in
  // via `color-scheme: dark` on `body:has(.mail-home)` in globals.css, which
  // overrides this document default for that subtree. Declaring "light" here
  // stops the browser from painting a dark canvas/scrollbars under a dark OS.
  colorScheme: "light",
};

const organizationLd = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: SITE_NAME,
  legalName: "Oblien LLC",
  url: SITE_URL,
  logo: `${SITE_URL}/android-chrome-512x512.png`,
  description: DESCRIPTION,
  foundingDate: "2024",
  sameAs: [
    "https://github.com/oblien/openship",
    "https://x.com/openshipio",
    "https://discord.gg/Q9eWNCeXjg",
  ],
  contactPoint: [
    {
      "@type": "ContactPoint",
      contactType: "customer support",
      email: "hello@openship.io",
      availableLanguage: ["English"],
    },
  ],
};

const websiteLd = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: SITE_NAME,
  url: SITE_URL,
  publisher: { "@type": "Organization", name: SITE_NAME, url: SITE_URL },
  inLanguage: "en-US",
};

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale: requested } = await params;
  const locale = hasLocale(routing.locales, requested) ? requested : routing.defaultLocale;
  const t = await getTranslations({ locale, namespace: "Metadata" });
  return {
    ...baseMetadata,
    title: { default: t("title"), template: TITLE_TEMPLATE },
    description: t("description"),
    openGraph: {
      ...baseMetadata.openGraph,
      locale,
      url: localizedHref("/", locale),
      title: t("title"),
      description: t("description"),
    },
    twitter: { ...baseMetadata.twitter, title: t("title"), description: t("description") },
    alternates: { ...baseMetadata.alternates, canonical: localizedHref("/", locale) },
  };
}

export default async function RootLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale: requested } = await params;
  const locale = hasLocale(routing.locales, requested) ? requested : routing.defaultLocale;
  const messages = await loadCatalog(locale);
  return (
    <html lang={locale} dir={locale === "ar" ? "rtl" : "ltr"} suppressHydrationWarning>
      <head>
        <link rel="describedby" href="/llms.txt" type="text/plain" />
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="preconnect" href="https://cdn.oblien.com" crossOrigin="anonymous" />
        <link rel="dns-prefetch" href="https://cdn.oblien.com" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify({ ...websiteLd, inLanguage: locale }) }}
        />
      </head>
      <body className="min-h-screen antialiased">
        <NextIntlClientProvider locale={locale} messages={clientMessages(messages)} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
        <LocalBrowserCapture />
        <Script id="google-tag-manager-init" strategy="afterInteractive">{`
          window.dataLayer = window.dataLayer || [];
          function gtag() { window.dataLayer.push(arguments); }
          gtag('js', new Date());
        `}</Script>
        <Script
          async
          src="https://www.googletagmanager.com/gtm.js?id=GTM-N5SBDZKV"
          strategy="afterInteractive"
        />
      </body>
    </html>
  );
}
