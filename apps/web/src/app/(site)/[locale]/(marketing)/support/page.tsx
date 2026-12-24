import type { Metadata, ResolvingMetadata } from "next";
import { BRAND_LINKS, CLOUD_DASHBOARD_URL, SUPPORT_EMAIL } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Navbar, Footer } from "@/components/landing";
import { StructuredData } from "@/components/marketing/structured-data";
import { localizedMetadata } from "@/i18n/metadata";
import { getCopy } from "@/i18n/copy-server";
import { getLocale } from "next-intl/server";
import { localizedHref } from "@/i18n/routing";
import { inheritSocialImages } from "@/lib/social-metadata";
import { SITE_URL } from "@/lib/sitemap-builder";
import styles from "./support.module.css";

const title = "Customer Support";
const description =
  "Email OpenShip or sign in to get help with your deployments, account or billing.";

export async function generateMetadata(_: unknown, parent: ResolvingMetadata) {
  const metadata: Metadata = {
    title,
    description,
    alternates: { canonical: "/support" },
    openGraph: { title, description, type: "website", siteName: "OpenShip" },
    twitter: { card: "summary_large_image", title, description },
  };
  return localizedMetadata(await inheritSocialImages(metadata, parent));
}

export default async function SupportPage() {
  const [locale, copy] = await Promise.all([getLocale(), getCopy()]);
  return (
    <>
      <Navbar />
      <main className={`site-container ${styles.support}`}>
        <StructuredData
          data={{
            "@context": "https://schema.org",
            "@type": "ContactPage",
            name: copy(title),
            description: copy(description),
            inLanguage: locale,
            url: SITE_URL + localizedHref("/support", locale),
            mainEntity: {
              "@type": "ContactPoint",
              contactType: "customer support",
              email: SUPPORT_EMAIL,
              url: `${CLOUD_DASHBOARD_URL}/support`,
            },
          }}
        />
        <header>
          <p className="marketing-eyebrow">{copy("Customer support")}</p>
          <h1>{copy("How can we help?")}</h1>
          <p>{copy(description)}</p>
        </header>
        <div className={`marketing-grid ${styles.options}`}>
          <section className="product-card">
            <FeatureIllustration name="mail" className="marketing-illustration" />
            <h2>{copy("Email support")}</h2>
            <p>
              {copy(
                "No sign-in needed. Tell us what happened and include your project name if you have one.",
              )}
            </p>
            <a className={styles.email} href={`mailto:${SUPPORT_EMAIL}`}>
              <bdi dir="ltr">{SUPPORT_EMAIL}</bdi>
              <Icon name="arrow-up-right" size={16} aria-hidden="true" />
            </a>
          </section>
          <section className="product-card">
            <FeatureIllustration name="dashboard-cli-desktop" className="marketing-illustration" />
            <h2>{copy("OpenShip dashboard")}</h2>
            <p>
              {copy(
                "Sign in to open a request, track its progress or reply to an existing conversation.",
              )}
            </p>
            <a className="th-btn" href={`${CLOUD_DASHBOARD_URL}/support`}>
              {copy("Sign in for support")}
              <Icon name="arrow-up-right" size={16} aria-hidden="true" />
            </a>
          </section>
        </div>
        <div className={styles.resources}>
          <a href={BRAND_LINKS.docs}>
            <Icon name="book" size={17} aria-hidden="true" />
            {copy("Read the documentation")}
          </a>
          <a href={BRAND_LINKS.community}>
            <Icon name="users" size={17} aria-hidden="true" />
            {copy("Ask the community")}
          </a>
        </div>
      </main>
      <Footer />
    </>
  );
}
