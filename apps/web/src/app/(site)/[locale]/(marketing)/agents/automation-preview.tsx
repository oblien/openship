import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { PreviewTabs } from "@/components/marketing/preview-tabs";
import { AGENT_WORKFLOWS, AUTOMATIONS_INTRO, PROJECT_SETUP } from "@/lib/agents";

function ProjectSettings() {
  const copy = useCopy();
  return (
    <dl className="incident-settings">
      {PROJECT_SETUP.settings.map(({ label, value }) => (
        <div key={label}>
          <dt>{copy(label)}</dt>
          <dd>
            <code dir="ltr">{value}</code>
          </dd>
        </div>
      ))}
    </dl>
  );
}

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
    <section
      id="automations"
      className="incident-section"
      aria-label={copy("Preview an agent task")}
    >
      <div className="agent-canvas incident-studio">
        <PreviewTabs
          name="incident"
          legend={copy("Preview an agent task")}
          options={AGENT_WORKFLOWS.map(({ id, title, icon }) => ({
            value: id,
            label: copy(title),
            icon,
            controls: `incident-${id}`,
          }))}
        />
        {AGENT_WORKFLOWS.map((item) => (
          <div className="incident-demo" key={item.id} id={`incident-${item.id}`}>
            <ol className="incident-flow">
              {item.steps.map(({ name, logo, task }) => (
                <li key={name}>
                  <Image
                    src={`/provider-logos/${logo}.svg`}
                    alt=""
                    width={34}
                    height={34}
                    unoptimized
                  />
                  <div>
                    <small>{name}</small>
                    {copy.rich(task, { channel: (text) => <bdi dir="ltr">{text}</bdi> })}
                  </div>
                </li>
              ))}
            </ol>
            <article className="incident-result">
              <div className="incident-meta">
                <span dir="ltr">{item.project}</span>
                <span>{copy(item.status)}</span>
              </div>
              <h3>{copy(item.result)}</h3>
              <p>{copy(item.finding)}</p>
              {item.id === "setup" && <ProjectSettings />}
              {item.id === "build" && <DraftFix />}
              {item.id === "health" && <ServiceRecovery />}
            </article>
          </div>
        ))}
      </div>
      <div className="incident-explainer">
        <div className="incident-request">
          <h2>{copy("Start with a prompt.")}</h2>
          <p>
            <q>{copy(PROJECT_SETUP.prompt)}</q>
          </p>
        </div>
        <div className="incident-response">
          <h2>{copy("Choose what happens next.")}</h2>
          <p>{copy(AUTOMATIONS_INTRO)}</p>
        </div>
        {AGENT_WORKFLOWS.map(({ id, guide }) => (
          <Link key={id} className="marketing-text-link" data-guide={id} href={guide.href}>
            {copy(guide.label)} <Icon name="arrow-right" size={17} aria-hidden="true" />
          </Link>
        ))}
      </div>
    </section>
  );
}
