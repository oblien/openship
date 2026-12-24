import { useCopy } from "@/i18n/use-copy";

import { Link } from "@/i18n/Link";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";

const SUPPORT_DETAILS = [
  {
    illustration: "resource-permissions",
    title: "Your permission",
    description:
      "Our team reviews technical details only when you ask for help or approve a review.",
  },
  {
    illustration: "audit-log",
    title: "Deployment details",
    description:
      "We check the deployment status, resource usage and settings related to the problem you reported.",
  },
  {
    illustration: "secrets-credentials",
    title: "Error reports",
    description:
      "Support sees what failed in a report with sensitive values removed. Your passwords and API keys stay private.",
  },
] satisfies {
  illustration: FeatureIllustrationName;
  title: string;
  description: string;
}[];

export function DataPrivacy() {
  const copy = useCopy();

  return (
    <section id="data-privacy" className="privacy-section" aria-labelledby="privacy-title">
      <div className="site-container privacy-layout">
        <div className="privacy-intro">
          <h2 id="privacy-title" className="privacy-title">
            {copy("What can support see?")}
          </h2>
          <p className="privacy-description">
            {copy(
              "If a deployment fails, you can ask us to investigate without sharing your source code, files or database contents.",
            )}
          </p>
          <div className="privacy-links">
            <Link href="/privacy#support-access" className="th-btn rounded-full px-6 py-3">
              {copy("Read our privacy policy")}
              <Icon name="arrow-right" className="size-4" aria-hidden="true" />
            </Link>
            <Link href="/terms#your-content">
              {copy("Terms of service")}
              <Icon name="arrow-right" className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </div>
        <ul className="privacy-commitments">
          {SUPPORT_DETAILS.map(({ title, description, illustration }) => (
            <li key={title} className="privacy-commitment">
              <FeatureIllustration name={illustration} className="privacy-art" />
              <div>
                <h3>{copy(title)}</h3>
                <p>{copy(description)}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
