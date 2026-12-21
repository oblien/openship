import { getLocale } from "next-intl/server";
import { Footer, Navbar } from "@/components/landing";
import { getCopy } from "@/i18n/copy-server";
import { getCloudPricing } from "@/lib/pricing";
import { pricingFaqs } from "./_data";
import { CloudPricingSection } from "./cloud-pricing-section";
import { ManagementPlans } from "./management-plans";
import { PublicMailPlans } from "./public-mail-plans";
import { PricingHero } from "./pricing-hero";
import { PlanFaqLink, PricingQuestions } from "./pricing-questions";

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
          <CloudPricingSection faq={<PlanFaqLink plan="compute" />} />
          <ManagementPlans management={pricing.management} faq={<PlanFaqLink plan="manage" />} />
          <PublicMailPlans faq={<PlanFaqLink plan="mail" />} />
        </div>
        <PricingQuestions faqs={pricingFaqs(pricing, copy)} />
      </main>
      <Footer />
    </>
  );
}
