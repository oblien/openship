"use client";

import { Fragment, useState } from "react";
import { useAppRotation } from "@repo/ui/app-rotation";
import { Icon } from "@repo/ui/icons";
import { MarketplaceLogo } from "@/components/apps/marketplace-logo";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";

type ShelfApp = {
  id: string;
  name: string;
  logo: string;
  category: string;
  description: string;
};

export function AppShelf({ apps }: { apps: readonly ShelfApp[] }) {
  const copy = useCopy();
  const count = Math.min(7, apps.length);
  const [selected, setSelected] = useState(Math.floor(count / 2));
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const { rootRef, visibleApps } = useAppRotation(apps, count, {
    paused: paused || hovered,
    pinned: selected,
    intervalMs: 2_000,
  });

  return (
    <>
      {apps.length > count && (
        <button
          type="button"
          className="ha-rotation"
          aria-label={paused ? copy("Resume app rotation") : copy("Pause app rotation")}
          onClick={() => setPaused(!paused)}
        >
          <Icon name={paused ? "play" : "pause"} size={15} aria-hidden="true" />
        </button>
      )}
      <div className="ha-shelf" ref={rootRef}>
        {visibleApps.map((app, index) => (
          <Fragment key={app.id}>
            <label
              className="ha-choice"
              onPointerEnter={(event) => setHovered(event.pointerType === "mouse")}
              onPointerLeave={() => setHovered(false)}
            >
              <input
                className="sr-only"
                type="radio"
                name="app-template"
                value={app.id}
                checked={index === selected}
                onChange={() => setSelected(index)}
                aria-controls={`template-${app.id}`}
              />
              <MarketplaceLogo id={app.id} logo={app.logo} name={app.name} large />
              <bdi>{app.name}</bdi>
            </label>
            <article className="ha-selection" id={`template-${app.id}`}>
              <div>
                <span>{app.category}</span>
                <h3>
                  <bdi>{app.name}</bdi>
                </h3>
              </div>
              <p>{app.description}</p>
              <Link href={`/apps/${app.id}`} className="spotlight-cta">
                {copy("View template")} <Icon name="arrow-up-right" size={16} aria-hidden="true" />
              </Link>
            </article>
          </Fragment>
        ))}
      </div>
    </>
  );
}
