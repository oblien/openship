import "./comparison-cards.css";
import { Icon } from "@repo/ui/icons";
import { AppLogo } from "@repo/ui/app-logo";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { getCopy } from "@/i18n/copy-server";
import { getLocale } from "next-intl/server";
import { getCloudPricing, money } from "@/lib/pricing";
import { comparisonName, type Comparison, type ComparisonPoint } from "@/lib/comparisons";

export async function ComparisonCell({
  row,
  side,
}: {
  row: ComparisonPoint;
  side: "ours" | "theirs";
}) {
  const copy = await getCopy();
  let value = row.figures?.[side];
  if (side === "ours" && row.figures?.cloudPlan) {
    const { tiers } = await getCloudPricing(await getLocale());
    const plan = tiers.find((tier) => tier.id === row.figures?.cloudPlan);
    // Only quote the live price while it still covers the workload in the example.
    if (
      plan?.billingMode === "monthly" &&
      plan.resourceLimits?.max_total_vcpus === 1 &&
      plan.resourceLimits.max_total_ram_mb === 4096 &&
      plan.resourceLimits.max_total_disk_gb === 50 &&
      (plan.limits.runningServices === null ||
        plan.limits.runningServices >= (row.figures.services ?? 1))
    ) {
      value = money(plan.price.monthly);
    }
  }
  return (
    <>
      {value && (
        <strong className="compare-figure">
          <bdi>{copy(value)}</bdi>
        </strong>
      )}
      {side === "ours" ? copy(row.ours, row.oursValues) : copy(row.theirs)}
    </>
  );
}

export function ComparisonMark({ comparison }: { comparison: Comparison }) {
  return (
    <span
      className={`compare-mark${comparison.logo ? " compare-provider-mark" : ""}`}
      aria-hidden="true"
    >
      {comparison.logo ? (
        <AppLogo
          slug={comparison.logo}
          src={`/provider-logos/${comparison.logo}.svg`}
          className="size-6"
          invertOnDark={false}
        />
      ) : comparison.group === "vps" ? (
        <Icon name="server" size={22} />
      ) : (
        <span>{comparison.name.slice(0, 2)}</span>
      )}
    </span>
  );
}

export function ComparisonCards({ items }: { items: readonly Comparison[] }) {
  const copy = useCopy();
  return (
    <div className="compare-grid">
      {items.map((item) => (
        <Link key={item.slug} href={`/compare/${item.slug}`} className="compare-card">
          <div className="compare-card-top">
            <ComparisonMark comparison={item} />
            <Icon name="arrow-up-right" size={18} aria-hidden="true" />
          </div>
          <h3>
            <bdi>{comparisonName(item, copy)}</bdi>
          </h3>
          <p>{copy(item.summary)}</p>
          <span className="compare-card-link">{copy("Compare with OpenShip")}</span>
        </Link>
      ))}
    </div>
  );
}
