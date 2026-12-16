import { Fragment } from "react";
import { Icon } from "@repo/ui/icons";
import { ComparisonCell, ComparisonMark } from "@/components/marketing/comparison-cards";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { FEATURED_COMPARISONS, comparisonName } from "@/lib/comparisons";

export async function Comparison() {
  const copy = await getCopy();

  return (
    <section
      id="comparison"
      className="site-container cmp-section"
      aria-labelledby="comparison-title"
    >
      <header className="landing-section-head">
        <h2 id="comparison-title">{copy("Why choose OpenShip")}</h2>
        <Link href="/compare">
          {copy("All comparisons")} <Icon name="arrow-right" size={16} aria-hidden="true" />
        </Link>
      </header>
      <fieldset>
        <legend className="sr-only">{copy("Compare platforms")}</legend>
        <div className="cmp-layout">
          {FEATURED_COMPARISONS.map((item, index) => {
            const name = comparisonName(item, copy);
            const title = copy("OpenShip vs {name}", { name });
            return (
              <Fragment key={item.slug}>
                <label className="cmp-choice">
                  <input
                    className="sr-only"
                    type="radio"
                    name="compare"
                    value={item.slug}
                    defaultChecked={index === 0}
                    aria-controls={`compare-${item.slug}`}
                  />
                  <ComparisonMark comparison={item} /> <bdi>{name}</bdi>
                  <Icon name="chevron-right" size={16} aria-hidden="true" />
                </label>
                <div id={`compare-${item.slug}`} className="cmp-match">
                  <h3>{copy(item.summary)}</h3>
                  <table aria-label={title}>
                    <thead>
                      <tr>
                        <td />
                        <th scope="col">
                          <span>
                            <i aria-hidden="true" />
                            OpenShip
                          </span>
                        </th>
                        <th scope="col">
                          <span>
                            <ComparisonMark comparison={item} /> <bdi>{name}</bdi>
                          </span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {item.highlights?.map((row) => (
                        <tr key={row.label} className={row.figures ? "cmp-example" : undefined}>
                          <th scope="row">{copy(row.label)}</th>
                          <td>
                            <ComparisonCell row={row} side="ours" />
                          </td>
                          <td>
                            <ComparisonCell row={row} side="theirs" />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="cmp-actions">
                    <Link href={`/compare/${item.slug}#sources`}>
                      {copy("Sources")} <Icon name="arrow-up-right" size={15} />
                    </Link>
                    <Link href={item.migration.href}>
                      {copy(item.migration.method)} <Icon name="arrow-right" size={16} />
                    </Link>
                    <Link href={`/compare/${item.slug}`}>
                      {title} <Icon name="arrow-up-right" size={17} />
                    </Link>
                  </div>
                </div>
              </Fragment>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
