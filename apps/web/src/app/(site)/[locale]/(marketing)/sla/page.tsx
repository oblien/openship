import type { Metadata, ResolvingMetadata } from "next";
import { Icon } from "@repo/ui/icons";
import { Navbar, Footer } from "@/components/landing";
import { MarketingIntro } from "@/components/marketing/marketing-intro";
import { getSlaSections } from "@/components/marketing/sla-terms";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { localizedMetadata } from "@/i18n/metadata";
import { CLOUD_SLA } from "@/lib/cloud-service";
import { inheritSocialImages } from "@/lib/social-metadata";

const title = "OpenShip Cloud service level agreement";
const description =
  "Monthly uptime commitments for paid OpenShip Cloud Spaces, with service credits and a clear claims process.";

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  return localizedMetadata(
    await inheritSocialImages(
      {
        title: { absolute: title },
        description,
        alternates: { canonical: "/sla" },
        openGraph: { title, description, url: "/sla", type: "article" },
        twitter: { title, description, card: "summary_large_image" },
      },
      parent,
    ),
  );
}

export default async function SlaPage() {
  const copy = await getCopy();
  const sections = getSlaSections(copy);
  const guarantees = [
    { value: CLOUD_SLA.standardUptimePercent, label: copy("Hobby and Starter") },
    { value: CLOUD_SLA.proUptimePercent, label: copy("Pro and Scale") },
  ];
  return (
    <>
      <Navbar />
      <main className="marketing-page legal-root">
        <MarketingIntro
          eyebrow={copy("Service level agreement")}
          title={copy("Cloud uptime SLA")}
          description={copy(
            "Every paid Cloud plan includes a monthly uptime guarantee. If we miss it, service credits can cover up to 100% of the affected Cloud Space’s monthly fee.",
          )}
        >
          <Link href="/support" className="marketing-text-link mt-6">
            {copy("Submit a claim")}
            <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
        </MarketingIntro>
        <div className="site-container pb-14">
          <dl className="grid gap-px overflow-hidden rounded-3xl border border-[var(--th-bd-default)] bg-[var(--th-bd-default)] sm:grid-cols-2">
            {guarantees.map((guarantee) => (
              <div key={guarantee.label} className="grid gap-3 bg-[var(--th-bg-card)] p-8 sm:p-10">
                <dt className="text-sm font-medium text-[var(--th-text-body)]">
                  {guarantee.label}
                </dt>
                <dd className="text-[var(--th-text-title)]">
                  <span className="block text-5xl font-medium tracking-tight">
                    <bdi>{guarantee.value}%</bdi>
                  </span>
                  <span className="mt-2 block text-sm text-[var(--th-text-body)]">
                    {copy("Monthly uptime guarantee")}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-5 max-w-3xl text-sm leading-relaxed text-[var(--th-text-body)]">
            {copy(
              "Applies to paid OpenShip Cloud Spaces. Your own servers, free trials and preview features are outside this SLA. The full coverage and exclusions below apply.",
            )}
          </p>
        </div>
        <section className="legal-body">
          <div className="legal-container">
            <div className="legal-grid">
              <aside className="legal-toc" aria-label={copy("Table of contents")}>
                <p className="legal-toc-title">{copy("On this page")}</p>
                <ol>
                  {sections.map((section, index) => (
                    <li key={section.id}>
                      <a href={`#${section.id}`}>
                        <span className="legal-toc-n">{String(index + 1).padStart(2, "0")}</span>
                        {section.title}
                      </a>
                    </li>
                  ))}
                </ol>
                <Link href="/terms" className="marketing-text-link mt-6">
                  {copy("Terms of service")}
                </Link>
              </aside>
              <article className="legal-article">
                {sections.map((section) => (
                  <section key={section.id} id={section.id} className="legal-section">
                    <header className="legal-section-head">
                      <h2 className="legal-section-title">{section.title}</h2>
                    </header>
                    {section.body.map((paragraph, index) => (
                      <p key={index} className="legal-p">
                        {paragraph}
                      </p>
                    ))}
                  </section>
                ))}
              </article>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
