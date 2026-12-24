import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useCopy } from "@/i18n/use-copy";
import { cloudFrom, mailFrom, money, type CloudPricing } from "@/lib/pricing";

export function PricingHero({ pricing }: { pricing: CloudPricing }) {
  const copy = useCopy();
  const options = [
    {
      id: "compute",
      href: "#plans",
      illustration: "deploy-anywhere",
      title: copy("Compute"),
      description: copy("Get a managed server with CPU, RAM and storage. Deploy straight from Git."),
      amount: cloudFrom(pricing),
      badge: copy("Same price at renewal"),
    },
    {
      id: "manage",
      href: "#manage-plans",
      illustration: "server-management",
      title: copy("Manage"),
      description: copy("Bring your own VPS or cloud account. We deploy and monitor your apps."),
      amount: pricing.management ? money(pricing.management.monthlyCents) : null,
    },
    {
      id: "email",
      href: "#email-plans",
      illustration: "mail",
      title: copy("Email"),
      description: copy("Send email from your app or host inboxes on your domain."),
      amount: mailFrom(pricing.mail, "sending"),
    },
  ] as const;

  return (
    <header className="site-container pp-hero">
      <h1>{copy("What do you want to do?")}</h1>
      <nav className="pp-choices" aria-label={copy("Pricing")}>
        {options.map((option) => (
          <a key={option.id} className={`pp-choice pp-choice--${option.id}`} href={option.href}>
            <div className="pp-choice-art">
              <FeatureIllustration name={option.illustration} aria-hidden="true" />
              {"badge" in option && (
                <span className="pp-choice-badge">
                  <Icon name="lock" size={14} aria-hidden="true" />
                  {option.badge}
                </span>
              )}
            </div>
            <h2>{option.title}</h2>
            <p>{option.description}</p>
            <div className="pp-choice-footer">
              <span>
                {option.amount
                  ? copy.rich("From <price>{amount}</price>/month", {
                      amount: option.amount,
                      price: (amount) => <bdi dir="ltr">{amount}</bdi>,
                    })
                  : copy("View plans")}
              </span>
              <span className="pp-choice-arrow" aria-hidden="true">
                <Icon name="arrow-down" size={20} />
              </span>
            </div>
          </a>
        ))}
      </nav>
    </header>
  );
}
