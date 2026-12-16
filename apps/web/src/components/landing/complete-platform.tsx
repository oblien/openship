import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { FEATURES, getFeature } from "@/lib/features";
import { DEPLOYMENT_FLOW } from "@/lib/product";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { DarkSection } from "./dark-section";
import { RepositoryLabel } from "./repository-label";

const highlights = [
  "compose-multi-service",
  "preview-deployments",
  "logs-monitoring",
  "instant-rollbacks",
  "ai-mcp",
];

function DeploymentPreview() {
  const copy = useCopy();
  const branches = [
    { name: "main", label: copy("Production"), url: "storefront.example.com" },
    { name: "new-cart", label: copy("Preview"), url: "new-cart.storefront.example.com" },
  ];
  const steps = [
    {
      label: copy("Build the app"),
      icon: "layers",
      slug: "build-performance",
      detail: "npm run build",
    },
    {
      label: copy("Check service health"),
      icon: "activity",
      slug: "deployment-health-checks",
      detail: "GET /health 200",
    },
    {
      label: copy("Route traffic over HTTPS"),
      icon: "lock",
      slug: "domains-ssl",
      detail: "TLS 1.3",
    },
  ] as const;

  return (
    <div className="cp-demo">
      <div className="cp-repo" dir="ltr">
        <RepositoryLabel />
        <PreviewTabs
          name="deploy-branch"
          legend={copy("Choose a branch to preview a deployment")}
          options={branches.map(({ name }) => ({
            value: name,
            label: name,
            icon: "git-branch",
            controls: "branch-preview",
          }))}
        />
      </div>
      <div id="branch-preview">
        <div className="cp-command">
          <Icon name="terminal" size={18} aria-hidden="true" />
          <code dir="ltr">
            git push origin{" "}
            {branches.map(({ name }) => (
              <b key={name}>{name}</b>
            ))}
          </code>
        </div>
        <ol className="cp-steps">
          {steps.map(({ label, slug, icon, detail }) => (
            <li key={slug}>
              <Link href={`/features/${slug}`}>
                <span className="cp-step-icon">
                  <Icon name={icon} size={19} />
                </span>
                <span>{label}</span>
                <code dir="ltr">{detail}</code>
                <Icon name="check-circle" size={16} />
              </Link>
            </li>
          ))}
        </ol>
        <div aria-live="polite" aria-atomic="true">
          {branches.map(({ name, label, url }) => (
            <div className="cp-result" key={name}>
              <Icon name="globe" size={21} />
              <bdi>{url}</bdi>
              <small>{label}</small>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function CompletePlatform() {
  const copy = useCopy();

  return (
    <section id="features" className="cp-outer" aria-labelledby="platform-title">
      <DarkSection>
        <div className="site-container cp-container">
          <div className="cp-showcase">
            <header>
              <h2 id="platform-title" className="spotlight-title">
                {copy("Push your code.")}
                <br />
                <em>{copy("Get a live URL.")}</em>
              </h2>
              <p>{copy(DEPLOYMENT_FLOW)}</p>
              <Link href="/features" className="spotlight-cta">
                {copy("Explore all {count} features", { count: FEATURES.length })}
                <Icon name="arrow-right" size={17} aria-hidden="true" />
              </Link>
            </header>
            <DeploymentPreview />
          </div>
          <div className="cp-highlights">
            {highlights.map((slug) => {
              const feature = getFeature(slug);
              return (
                feature && (
                  <Link key={slug} href={`/features/${slug}`}>
                    <FeatureIllustration name={feature.illustration} className="cp-art" />
                    <span>
                      {copy(feature.title)} <Icon name="arrow-right" size={14} aria-hidden="true" />
                    </span>
                  </Link>
                )
              );
            })}
          </div>
        </div>
      </DarkSection>
    </section>
  );
}
