import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import type { pricingFaqs } from "./_data";

type Faqs = ReturnType<typeof pricingFaqs>;

export function PlanFaqLink({ plan }: { plan: Exclude<keyof Faqs, "general"> }) {
  const copy = useCopy();
  const links = {
    compute: [copy("Compute FAQ"), copy("VMs, privacy and billing")],
    manage: [copy("Manage FAQ"), copy("Traffic, SSH credentials and cancellation")],
    mail: [copy("Mail FAQ"), copy("Mailboxes, the Sending API and newsletters")],
  };
  const [title, topics] = links[plan];
  return (
    <a href={`#faq-${plan}`} className="pp-plan-faq">
      <span>{title}</span>
      <span className="pp-faq-topics">{topics}</span>
      <Icon name="arrow-down" size={16} aria-hidden="true" />
    </a>
  );
}

export function PricingQuestions({ faqs }: { faqs: Faqs }) {
  const copy = useCopy();
  const groups = [
    { key: "compute", label: copy("Compute"), illustration: "deploy-anywhere" },
    { key: "manage", label: copy("Manage"), illustration: "server-management" },
    { key: "mail", label: copy("Email"), illustration: "mail" },
    { key: "general", label: copy("Self-hosting"), illustration: "migration-import" },
  ] as const;

  return (
    <section className="pp-faq-section site-container" aria-labelledby="pricing-questions">
      <header className="pp-faq-head">
        <h2 id="pricing-questions">{copy("Pricing questions")}</h2>
        <Link href="/support" className="pp-text-link">
          {copy("Talk to our team ")}
          <Icon name="arrow-right" size={16} aria-hidden="true" />
        </Link>
      </header>
      <div className="pp-faq-layout">
        <nav aria-labelledby="pricing-questions" className="pp-faq-nav">
          {groups.map(({ key, label, illustration }) => (
            <a key={key} href={`#faq-${key}`}>
              <FeatureIllustration name={illustration} aria-hidden="true" />
              {label}
              <Icon name="chevron-right" size={16} aria-hidden="true" />
            </a>
          ))}
        </nav>
        <div className="pp-faq-groups">
          {groups.map(({ key, label }) => (
            <section key={key} id={`faq-${key}`} aria-label={label} tabIndex={-1} className="pp-faq-list">
              <h3>{label}</h3>
              {faqs[key].map(({ q, a, link }) => (
                <details key={q} className="pp-faq-item">
                  <summary>
                    {q}
                    <Icon name="plus" size={18} className="pp-faq-icon" aria-hidden="true" />
                  </summary>
                  <p>
                    {a}
                    {link && (
                      <>
                        {" "}
                        <Link href={link.href}>{link.label}</Link>
                      </>
                    )}
                  </p>
                </details>
              ))}
            </section>
          ))}
        </div>
      </div>
    </section>
  );
}
