import { getLocale } from "next-intl/server";
import { Icon } from "@repo/ui/icons";
import { Footer, Navbar } from "@/components/landing";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { getCloudPricing } from "@/lib/pricing";
import { faq } from "./_data";
import { CloudPricingSection } from "./cloud-pricing-section";
import { ManagementPlans } from "./management-plans";
import { PublicMailPlans } from "./public-mail-plans";
import { PricingHero } from "./pricing-hero";

export const revalidate = 60;

export default async function PricingPage() {
  const copy = await getCopy();

  const pricing = await getCloudPricing(await getLocale());
  return (
    <>
      <Navbar />
      <main className="pp-root">
        <PricingHero pricing={pricing} />
        <div className="site-container-wide">
          <CloudPricingSection />
          <ManagementPlans management={pricing.management} />
          <PublicMailPlans />
        </div>
        <section className="pp-faq-section">
          <div className="site-container pp-faq-layout">
            <header className="pp-faq-head">
              <h2>{copy("Pricing questions")}</h2>
              <Link href="/support" className="pp-text-link">
                {copy("Talk to our team ")}
                <Icon name="arrow-right" className="size-4" aria-hidden="true" />
              </Link>
            </header>
            <div className="pp-faq-list">
              {faq(pricing, copy).map((item) => (
                <details key={item.q} className="pp-faq-item">
                  <summary>
                    <span>{copy(item.q)}</span>
                    <Icon name="chevron-down" className="pp-faq-icon" aria-hidden="true" />
                  </summary>
                  <p>{copy(item.a)}</p>
                </details>
              ))}
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
