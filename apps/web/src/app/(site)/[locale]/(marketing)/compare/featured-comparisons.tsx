import { Fragment } from "react";
import { Icon } from "@repo/ui/icons";
import {
  ComparisonCell,
  ComparisonBrand,
  ComparisonOption,
} from "@/components/marketing/comparison-cards";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { FEATURED_COMPARISONS, comparisonName } from "@/lib/comparisons";

export async function FeaturedComparisons() {
  const copy = await getCopy();

  return (
    <fieldset className="compare-picker">
      <legend className="sr-only">{copy("Compare with OpenShip")}</legend>
      <div className="compare-options">
        {FEATURED_COMPARISONS.map((item, index) => {
          const name = comparisonName(item, copy);
          const heading = copy("OpenShip vs {name}", { name });
          return (
            <Fragment key={item.slug}>
              <ComparisonOption item={item} selected={index === 0} className="compare-option" />
              <section className="compare-pair" id={`compare-${item.slug}`} aria-label={heading}>
                {(["ours", "theirs"] as const).map((side) => (
                  <div
                    className="compare-side"
                    key={side}
                    data-side={side}
                    style={{ gridRow: `span ${1 + (item.highlights?.length ?? 0)}` }}
                  >
                    <h2>
                      <ComparisonBrand provider={side === "ours" ? undefined : item} />
                    </h2>
                    {item.highlights?.map((row) => (
                      <div className="compare-point" key={row.label}>
                        <h3>
                          {row.icon && <Icon name={row.icon} size={17} aria-hidden="true" />}
                          {copy(row.label)}
                        </h3>
                        <p>
                          <ComparisonCell row={row} side={side} />
                        </p>
                      </div>
                    ))}
                  </div>
                ))}
                <div className="compare-next">
                  <Link href={`/compare/${item.slug}`} className="th-btn compare-button">
                    {heading}
                    <Icon name="arrow-right" size={17} aria-hidden="true" />
                  </Link>
                  <Link href={item.migration.href} className="marketing-text-link">
                    {copy(item.migration.method)}
                    <Icon name="arrow-up-right" size={16} aria-hidden="true" />
                  </Link>
                  <Link href={`/compare/${item.slug}#sources`} className="marketing-text-link">
                    {copy("Sources")}
                    <Icon name="arrow-up-right" size={15} aria-hidden="true" />
                  </Link>
                </div>
              </section>
            </Fragment>
          );
        })}
        <a className="compare-jump" href="#platforms">
          {copy("All platforms")} <Icon name="chevron-down" size={15} aria-hidden="true" />
        </a>
      </div>
    </fieldset>
  );
}
