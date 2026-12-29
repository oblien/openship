import { Fragment } from "react";
import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { DEPLOYMENT_DESTINATIONS, providerPath } from "@/lib/cloud-providers";
import { DeploymentDiagram } from "./deployment-diagram";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";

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
              "Run your apps, APIs and background jobs on a VPS or across multiple clouds. Deploy from Git or a Docker image and track every release in OpenShip.",
            )}
          </p>
        </header>

        <fieldset>
          <legend className="sr-only">{copy("Cloud providers")}</legend>
          <div className="cloud-picker">
            {DEPLOYMENT_DESTINATIONS.map((destination) => {
              const { id, shortName, logo } = destination;
              const name = copy(destination.name);
              return (
                <Fragment key={id}>
                  <label className="cloud-choice" data-provider={id}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="cloud-provider"
                      value={id}
                      defaultChecked={id === "servers"}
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
                      <h3>{copy(destination.title)}</h3>
                      <p>{copy(destination.description)}</p>
                      <p>{copy(destination.options)}</p>
                      <Link
                        href={providerPath(id)}
                        className="th-btn rounded-full px-6 py-3 text-[14px]"
                      >
                        {id === "servers"
                          ? copy("Manage your own servers")
                          : copy("Explore {provider}", { provider: shortName })}{" "}
                        <Icon name="arrow-right" size={16} aria-hidden="true" />
                      </Link>
                    </div>
                    <DeploymentDiagram
                      runtime={destination.runtime}
                      resources={destination.resources}
                    />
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
