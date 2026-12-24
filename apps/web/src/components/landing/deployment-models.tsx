import { Icon } from "@repo/ui/icons";
import { getLocale } from "next-intl/server";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { cloudFrom, getCloudPricing } from "@/lib/pricing";
import { SELF_HOST_CTA_HREF } from "@/lib/self-host-link";

function HostingMark({ model }: { model: "cloud" | "self-hosted" | "hybrid" }) {
  return (
    <svg viewBox="0 0 56 56" width="56" height="56" fill="currentColor" aria-hidden="true">
      {model === "cloud" && (
        <path
          fillRule="evenodd"
          d="M14 45a12 12 0 0 1-2-23.8A16.7 16.7 0 0 1 44.2 23 11 11 0 0 1 42 45Zm14-9a8 8 0 1 0 0-16 8 8 0 1 0 0 16Zm0-2.7a5.3 5.3 0 1 0 0-10.6 5.3 5.3 0 1 0 0 10.6Z"
        />
      )}
      {model === "self-hosted" && (
        <>
          <rect x="5" y="8" width="46" height="18" rx="6" fill="#96969f" />
          <rect x="5" y="30" width="46" height="18" rx="6" />
          <path
            d="M13 17h11m-11 22h11m18-22h.1M42 39h.1"
            stroke="#101011"
            strokeWidth="3.5"
            strokeLinecap="round"
          />
        </>
      )}
      {model === "hybrid" && (
        <g fill="none" strokeWidth="7">
          <circle cx="19" cy="28" r="14" stroke="#96969f" />
          <circle cx="37" cy="28" r="14" stroke="currentColor" />
          <path d="M19 14A14 14 0 0 1 33 28" stroke="#96969f" />
        </g>
      )}
    </svg>
  );
}

export async function DeploymentModels() {
  const copy = await getCopy();
  const from = cloudFrom(await getCloudPricing(await getLocale()));
  const models = [
    {
      title: copy("OpenShip Cloud"),
      detail: from ? copy("From {amount}/month", { amount: from }) : copy("Managed by OpenShip"),
      model: "cloud",
      description: copy(
        "We run OpenShip for you. Share CPU, memory and storage across your apps, databases and workers.",
      ),
      cta: copy("View pricing"),
      href: "/pricing#plans",
    },
    {
      title: copy("Self-hosted"),
      detail: copy("Free & open-source"),
      model: "self-hosted",
      description: copy(
        "Run OpenShip for free on a VPS, a dedicated server or your homelab. Manage it from the browser, desktop app or CLI.",
      ),
      cta: copy("Start self-hosting"),
      href: SELF_HOST_CTA_HREF,
    },
    {
      title: copy("Hybrid"),
      detail: copy("Cloud + your servers"),
      model: "hybrid",
      description: copy(
        "Connect OpenShip Cloud to your self-hosted dashboard. Choose a managed server or one of your own for each project.",
      ),
      cta: copy("Explore hybrid"),
      href: "/docs/guides/cloud-workspaces#use-cloud-from-self-hosted-openship",
    },
  ] as const;

  return (
    <section id="hosting" className="dm-section" aria-labelledby="hosting-title">
      <div className="dm-surface" data-section="dark">
        <div className="site-container">
          <h2 id="hosting-title" className="spotlight-title">
            {copy("Choose how to run OpenShip.")}
          </h2>
          <div className="dm-options">
            {models.map(({ title, detail, model, description, cta, href }) => (
              <article key={model} data-model={model}>
                <HostingMark model={model} />
                <div>
                  <h3>{title}</h3>
                  <span>{detail}</span>
                </div>
                <p>{description}</p>
                <Link className="spotlight-cta" href={href}>
                  {cta} <Icon name="arrow-right" size={17} />
                </Link>
              </article>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
