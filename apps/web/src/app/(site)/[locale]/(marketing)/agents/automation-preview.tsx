import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { AUTOMATIONS_INTRO, INCIDENT_EXAMPLES } from "@/lib/agents";

function ServiceRecovery() {
  const copy = useCopy();
  return (
    <div className="incident-chart" dir="ltr">
      <div>
        <code>GET /health</code>
        <code>200 OK</code>
      </div>
      <svg viewBox="0 0 400 50" aria-hidden="true" fill="none" strokeWidth="2.4">
        <path d="M0 10h23l6-4 5 7 12-3h10l6-3 8 25 10 10h65" stroke="#ce6161" />
        <path
          d="M145 42h23l9-23 9-11 12 3 9-6 9 8 18-4 13 2 8-3 13 3 9-3 9 5 18-5 19 3 10-4 16 5 12-3 18 2h12"
          stroke="#329968"
        />
        <circle cx="391" cy="11" r="4" fill="#329968" />
        <path d="M150 0v50" stroke="#a1a1ab" strokeDasharray="3 3" strokeWidth="1.5" />
      </svg>
      <div>
        <span>14:02</span>
        <span dir="auto">{copy("Restart")}</span>
        <span>14:05</span>
      </div>
    </div>
  );
}

function DraftFix() {
  return (
    <div className="incident-diff" dir="ltr">
      <code>src/checkout.tsx</code>
      <code>
        <del>- import Cart from "./Cart";</del>
      </code>
      <code>
        <ins>+ import Cart from "./ui/Cart";</ins>
      </code>
    </div>
  );
}

export function AutomationPreview() {
  const copy = useCopy();
  return (
    <section id="automations" className="incident-section" aria-labelledby="incident-title">
      <div className="agent-canvas incident-studio">
        <PreviewTabs
          name="incident"
          legend={copy("Choose an incident to preview")}
          options={INCIDENT_EXAMPLES.map(({ id, title, icon }) => ({
            value: id,
            label: copy(title),
            icon,
            controls: `incident-${id}`,
          }))}
        />
        {INCIDENT_EXAMPLES.map((item) => (
          <div className="incident-demo" key={item.id} id={`incident-${item.id}`}>
            <ol className="incident-flow">
              <li>
                <Image
                  src={`/provider-logos/${item.logo}.svg`}
                  alt=""
                  width={34}
                  height={34}
                  unoptimized
                />
                <div>
                  <small>{item.agent}</small>
                  {copy(item.task)}
                </div>
              </li>
              <li>
                <Image
                  src={`/provider-logos/${item.destinationLogo}.svg`}
                  alt=""
                  width={34}
                  height={34}
                  unoptimized
                />
                <div>
                  <small>{item.destination}</small>
                  {copy(item.action)}
                </div>
              </li>
              <li>
                <Image
                  src="/provider-logos/slack-icon.svg"
                  alt=""
                  width={34}
                  height={34}
                  unoptimized
                />
                <div>
                  <small>Slack</small>
                  {copy.rich("Notify <channel>#deploys</channel>", {
                    channel: (text) => <bdi dir="ltr">{text}</bdi>,
                  })}
                </div>
              </li>
            </ol>
            <article className="incident-result">
              <div className="incident-meta">
                <span dir="ltr">
                  {item.id === "build" ? "storefront / web" : "storefront / api"}
                </span>
                <span>{item.id === "build" ? copy("Draft PR") : copy("Healthy")}</span>
              </div>
              <h3>{copy(item.result)}</h3>
              <p>{copy(item.finding)}</p>
              {item.id === "build" ? <DraftFix /> : <ServiceRecovery />}
            </article>
          </div>
        ))}
      </div>
      <div className="incident-explainer">
        <div>
          <h2 id="incident-title">{copy("Choose what happens next.")}</h2>
          <p>{copy(AUTOMATIONS_INTRO)}</p>
        </div>
        <Link className="marketing-text-link" href="/docs/dashboard/assistant#automations">
          {copy("Set up an automation")} <Icon name="arrow-right" size={17} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}
