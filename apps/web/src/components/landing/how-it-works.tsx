import { Fragment } from "react";
import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { deploymentDestinations, type DeploymentDestination } from "@/lib/cloud-providers";
import { ServiceLabel } from "@/components/marketing/service-label";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { RepositoryLabel } from "./repository-label";
import { ServiceBranches } from "./service-branches";

function DeploymentDiagram({ destination }: { destination: DeploymentDestination }) {
  return (
    <div className="cloud-graph" dir="ltr">
      <div className="cloud-source">
        <RepositoryLabel />
        <span>
          <Icon name="git-branch" size={14} aria-hidden="true" /> main
        </span>
      </div>
      <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true">
        <path d="M300 0V60" />
      </svg>
      <div className="cloud-runtime">
        <ServiceLabel service={destination.runtime} />
      </div>
      <ServiceBranches />
      <ul className="cloud-resources">
        {destination.resources.map((service) => (
          <li key={service.name}>
            <ServiceLabel service={service} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export async function HowItWorks() {
  const copy = await getCopy();

  return (
    <section id="how-it-works" className="cloud-section" aria-labelledby="cloud-title">
      <div className="site-container">
        <header className="spotlight-intro">
          <h2 id="cloud-title" className="spotlight-title">
            {copy("All your clouds.")} <em>{copy("One way to deploy.")}</em>
          </h2>
          <p>
            {copy(
              "Run your website on Cloudflare, your API on AWS and your background jobs on Google Cloud. Deploy and manage them all from one dashboard.",
            )}
          </p>
        </header>

        <fieldset>
          <legend className="sr-only">{copy("Cloud providers")}</legend>
          <div className="cloud-picker">
            {deploymentDestinations(copy).map((destination) => {
              const { id, name, shortName, logo } = destination;
              return (
                <Fragment key={id}>
                  <label className="cloud-choice" data-provider={id}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="cloud-provider"
                      value={id}
                      defaultChecked={id === "aws"}
                      aria-controls={`cloud-${id}`}
                    />
                    <Image src={logo} alt="" width={40} height={40} unoptimized />
                    <span className="cloud-name">{name}</span>
                    <span className="cloud-name-short">{id === "gcp" ? "GCP" : shortName}</span>
                  </label>
                  <article
                    id={`cloud-${id}`}
                    className="cloud-example"
                    data-provider={id}
                    aria-label={name}
                  >
                    <div className="cloud-copy">
                      <h3>{destination.title}</h3>
                      <p>{destination.description}</p>
                      <p>{destination.options}</p>
                      <Link
                        href={`/cloud-providers#${id}`}
                        className="th-btn rounded-full px-6 py-3 text-[14px]"
                      >
                        {id === "servers"
                          ? copy("Manage your own servers")
                          : copy("Explore {provider}", { provider: shortName })}{" "}
                        <Icon name="arrow-right" size={16} aria-hidden="true" />
                      </Link>
                    </div>
                    <DeploymentDiagram destination={destination} />
                  </article>
                </Fragment>
              );
            })}
          </div>
        </fieldset>

        <Link href="/docs/api/migration#link-a-deployment-in-place" className="cloud-import">
          <FeatureIllustration name="migration-import" className="cloud-import-art" />
          <div>
            <h3>{copy("Already running on AWS or Cloudflare?")}</h3>
            <p>{copy("Import an existing app without redeploying it or changing DNS.")}</p>
          </div>
          <span>
            {copy("Explore imports")} <Icon name="arrow-right" size={16} aria-hidden="true" />
          </span>
        </Link>
      </div>
    </section>
  );
}
