import { getLocale } from "next-intl/server";
import { Icon } from "@repo/ui/icons";
import { Footer, Navbar } from "@/components/landing";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { getCloudPricing } from "@/lib/pricing";
import { pricingFaqs, type FaqItem } from "./_data";
import { CloudPricingSection } from "./cloud-pricing-section";
import { ManagementPlans } from "./management-plans";
import { PublicMailPlans } from "./public-mail-plans";
import { PricingHero } from "./pricing-hero";

export const revalidate = 60;

function PlanFaq({ title, topics, items }: { title: string; topics: string; items: FaqItem[] }) {
  return (
    <details className="pp-plan-faq">
      <summary>
        <span>{title}</span>
        <span className="pp-faq-topics">{topics}</span>
        <Icon name="chevron-down" className="pp-faq-icon" aria-hidden="true" />
      </summary>
      <dl>
        {items.map(({ q, a, link }) => (
          <div key={q}>
            <dt>{q}</dt>
            <dd>
              {a}
              {link && (
                <>
                  {" "}
                  <Link href={link.href}>{link.label}</Link>
                </>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export default async function PricingPage() {
  const copy = await getCopy();

  const pricing = await getCloudPricing(await getLocale());
  const faqs = pricingFaqs(pricing, copy);
  return (
    <>
      <Navbar />
      <main className="pp-root">
        <PricingHero pricing={pricing} />
        <div className="site-container-wide">
          <CloudPricingSection
            faq={
              <PlanFaq
                title={copy("Compute FAQ")}
                topics={copy("VMs, privacy and billing")}
                items={faqs.compute}
              />
            }
          />
          <ManagementPlans
            management={pricing.management}
            faq={
              <PlanFaq
                title={copy("Manage FAQ")}
                topics={copy("Traffic, SSH credentials and cancellation")}
                items={faqs.manage}
              />
            }
          />
          <PublicMailPlans
            faq={
              <PlanFaq
                title={copy("Mail FAQ")}
                topics={copy("Mailboxes, the Sending API and newsletters")}
                items={faqs.mail}
              />
            }
          />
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
              {faqs.general.map((item) => (
                <details key={item.q} className="pp-faq-item">
                  <summary>
                    <span>{item.q}</span>
                    <Icon name="chevron-down" className="pp-faq-icon" aria-hidden="true" />
                  </summary>
                  <p>{item.a}</p>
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
