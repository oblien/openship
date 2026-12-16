import type { ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { UI } from "@/lib/pricing";

export const formatPlanCount = (value: number | null | undefined) =>
  value === undefined ? "Not listed" : value === null ? "No set limit" : value.toLocaleString("en");

type Fact = { label: string; value: string; href?: string };

export function PlanFacts({ facts }: { facts: Fact[] }) {
  const copy = useCopy();

  return (
    <dl className="pp-plan-limits">
      {facts.map(({ label, value, href }) => (
        <div className="pp-plan-limit" key={label}>
          <dt>{href ? <Link href={href}>{copy(label)}</Link> : copy(label)}</dt>
          <dd>{copy(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PlanCard({
  name,
  description,
  amount,
  per,
  billingNote,
  comparison,
  href,
  cta,
  popular,
  support,
  benefits = [],
  children,
}: {
  name: string;
  description: string;
  amount: string;
  per?: string | null;
  billingNote: ReactNode;
  comparison?: ReactNode;
  href: string;
  cta: string;
  popular?: boolean;
  support: string;
  benefits?: string[];
  children: ReactNode;
}) {
  const copy = useCopy();

  return (
    <article
      className={`pp-plan${popular ? " pp-plan--highlight" : ""}`}
      aria-label={copy("{value0} plan", { value0: String(name) })}
    >
      <div className="pp-plan-heading">
        <h3 className="pp-plan-name">{copy(name)}</h3>
        {popular && <span className="pp-plan-ribbon">{copy(UI.mostPopular)}</span>}
      </div>
      <p className="pp-plan-lead">{copy(description)}</p>
      <div className="pp-plan-price-block">
        <div className="pp-plan-price">
          <span className="pp-plan-charge">
            <bdi className="pp-plan-amt">{copy(amount)}</bdi>
            {per && <span className="pp-plan-per">{copy(per)}</span>}
          </span>
          {comparison}
        </div>
        <p className="pp-plan-billing">{copy(billingNote)}</p>
      </div>
      <Link href={href} className="pp-plan-cta">
        {copy(cta)} <Icon name="arrow-right" size={16} aria-hidden="true" className="shrink-0 rtl:rotate-180" />
      </Link>
      <div className="pp-plan-details">{children}</div>
      <ul className="pp-plan-support">
        {[...benefits, support].map((benefit) => (
          <li key={benefit}>
            <Icon name="check" size={16} aria-hidden="true" />
            {copy(benefit)}
          </li>
        ))}
      </ul>
    </article>
  );
}
