"use client";

import { Fragment, useState, type ReactNode } from "react";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { CatalogSearch } from "@/components/marketing/catalog-search";
import { MarketingSection } from "@/components/marketing/marketing-section";

type Category = {
  id: string;
  title: string;
  description: string;
  items: { slug: string; search: string; card: ReactNode }[];
};

export function FeatureCatalog({ categories }: { categories: Category[] }) {
  const copy = useCopy();
  const [query, setQuery] = useState("");
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = categories.flatMap((category) => {
    const items = category.items.filter(({ search }) =>
      terms.every((term) => search.includes(term)),
    );
    return items.length ? [{ ...category, items }] : [];
  });

  return (
    <div className="site-container ft-catalog">
      <div className="ft-toolbar">
        <CatalogSearch label={copy("Search features")} value={query} onChange={setQuery} />
        <nav className="ft-category-nav" aria-label={copy("Feature categories")}>
          {groups.map(({ id, title, items }) => (
            <Link key={id} href={`#${id}`}>
              {title}
              <span>{items.length}</span>
            </Link>
          ))}
        </nav>
      </div>
      <p role="status" className={groups.length ? "sr-only" : "ft-empty"}>
        {groups.length
          ? copy("{features} features · {categories} categories", {
              features: groups.reduce((total, group) => total + group.items.length, 0),
              categories: groups.length,
            })
          : copy("Try another name or category.")}
      </p>
      {groups.map(({ id, title, description, items }) => (
        <MarketingSection key={id} id={id} title={title} description={description}>
          <div className="marketing-grid">
            {items.map(({ slug, card }) => (
              <Fragment key={slug}>{card}</Fragment>
            ))}
          </div>
        </MarketingSection>
      ))}
    </div>
  );
}
