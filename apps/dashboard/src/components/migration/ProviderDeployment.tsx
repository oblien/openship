"use client";

import type { ReactNode } from "react";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { providerImportLabel, type ProviderInspection } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { ImportResourceLogo } from "./ImportResourceLogo";
import { EcsReview } from "./EcsReview";

type Details = { deployment: ProviderInspection };

function componentSubtitle(d: ProviderInspection) {
  const [only] = d.components;
  const inline =
    d.components.length === 1 &&
    only?.name === d.name &&
    d.detail &&
    only.detail.startsWith(d.detail + " · ");
  return inline ? only.detail : undefined;
}

export function DeploymentDetails({
  deployment: d,
  historyOnly = false,
  actions,
}: Details & { historyOnly?: boolean; actions?: ReactNode }) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const subtitle = componentSubtitle(d) ?? d.detail;
  const identifiers = [
    [copy.resourceId, d.id === d.name ? undefined : d.id],
    [copy.revision, d.revision],
  ].filter((row) => row[1]);
  return (
    <div className="min-w-0 space-y-4">
      <section className="rounded-2xl bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <h2 className="break-all font-semibold">{d.name}</h2>
            {subtitle && subtitle !== d.name && (
              <p className="mt-1 break-words text-sm text-muted-foreground">{subtitle}</p>
            )}
          </div>
          <span className="rounded-full bg-muted px-3 py-1 text-xs">{d.status}</span>
        </div>
        {d.domains.length > 0 && (
          <dl className="space-y-4 border-t border-border/60 p-5 text-sm">
            <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-muted-foreground">{copy.domains}</dt>
              <dd className="space-y-2">
                {d.domains.map((domain) => (
                  <a
                    key={domain}
                    href={`https://${domain}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex w-fit items-center gap-1 break-all hover:underline"
                  >
                    {domain}
                    <Icon name="arrow-up-right" className="size-4 shrink-0 text-muted-foreground" />
                  </a>
                ))}
              </dd>
            </div>
          </dl>
        )}
        {identifiers.length > 0 && (
          <details className="border-t border-border/60 px-5 py-3 text-sm">
            <DisclosureSummary className="text-muted-foreground">{copy.details}</DisclosureSummary>
            <dl className="space-y-3 pt-3">
              {identifiers.map(([label, value]) => (
                <div key={label} className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)]">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="break-all font-mono text-xs leading-5">{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
        {actions && <div className="space-y-3 border-t border-border/60 p-5">{actions}</div>}
      </section>
      {d.warnings.map((w) => (
        <p key={w} className="rounded-xl bg-warning-bg p-4 text-sm text-warning">
          {w}
        </p>
      ))}
      {!historyOnly && <ProviderResources deployment={d} />}
      {d.releases.length > 0 && (
        <section className="rounded-2xl bg-card px-5 py-4">
          <h2 className="mb-2 font-semibold">{copy.releases}</h2>
          <ol className="max-h-72 divide-y divide-border/50 overflow-auto">
            {d.releases.map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-baseline justify-between gap-2 py-3 text-sm"
              >
                <div className="min-w-0">
                  <p className="break-all font-mono text-xs">{r.id}</p>
                  {r.detail && <p className="mt-1 text-xs text-muted-foreground">{r.detail}</p>}
                </div>
                {r.createdAt && (
                  <time className="text-xs text-muted-foreground" dateTime={r.createdAt}>
                    {new Date(r.createdAt).toLocaleString()}
                  </time>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

export function ProviderResources({
  deployment: d,
  project = false,
}: Details & { project?: boolean }) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const inline = componentSubtitle(d);
  return (
    <>
      {d.ecs && <EcsReview ecs={d.ecs} showTopology={!project} />}
      {!!d.related?.length && (
        <section className="rounded-2xl bg-card px-5 pt-5 pb-2">
          <h3 className="font-semibold">
            {t.migration.accountDiscovery.related} · {d.related.length}
          </h3>
          <div className="mt-2 divide-y divide-border/50">
            {d.related.map((item) => (
              <div
                key={JSON.stringify([item.kind, item.region, item.id])}
                className="flex items-center gap-3 py-3 text-sm"
              >
                <ImportResourceLogo kind={item.kind} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{item.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[providerImportLabel(item.kind), item.region, item.detail]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <span className="text-xs text-muted-foreground">{item.status}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {!d.ecs && (project || !inline) && d.components.length > 0 && (
        <section className="rounded-2xl bg-card px-5 py-4">
          <h2 className="mb-2 font-semibold">{copy.resources}</h2>
          <div className="divide-y divide-border/50">
            {d.components.map((c, i) => (
              <div key={i} className="flex flex-wrap justify-between gap-2 py-3 text-sm">
                <span className="break-all">{c.name}</span>
                <span className="break-all text-muted-foreground">{c.detail}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {!d.ecs && d.variables.length > 0 && (
        <section className="space-y-3 rounded-2xl bg-card p-5">
          <h2 className="font-semibold">{copy.variables}</h2>
          <div className="flex flex-wrap gap-2">
            {d.variables.map((name) => (
              <code key={name} className="break-all rounded-lg bg-muted px-2.5 py-1.5 text-xs">
                {name}
              </code>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
