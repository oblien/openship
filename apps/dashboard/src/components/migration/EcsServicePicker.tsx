"use client";

import { useMemo, useState, type ReactNode } from "react";
import { type EcsInspection, type EcsSelection, providerImportLabel } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { AppLogo } from "@/components/AppLogo";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/input";
import { resourceKey, selectedEcs } from "./ecs-import-model";

export function EcsServicePicker({
  ecs,
  cluster,
  disabled,
  initial,
  onReview,
  open,
  error,
}: {
  ecs: EcsInspection;
  cluster: string;
  disabled: boolean;
  initial?: EcsSelection;
  onReview: (scope: EcsSelection) => void;
  open: (id: string) => void;
  error: ReactNode;
}) {
  const { t } = useI18n();
  const { discover: d, linked: copy } = t.migration;
  const [query, search] = useState("");
  const [resourceQuery, filterResources] = useState("");
  const [selected, select] = useState(() => new Set(initial?.services ?? []));
  const [changes, change] = useState(
    () =>
      new Map(
        initial
          ? ecs.resources.map((resource) => {
              const previous = initial.resources.find(
                (r) => resourceKey(r) === resourceKey(resource),
              );
              return [
                resourceKey(resource),
                new Set([
                  ...(previous?.services ?? []),
                  ...resource.services.filter((s) => !initial.services.includes(s)),
                ]),
              ] as const;
            })
          : [],
      ),
  );
  const scope = useMemo(() => selectedEcs(ecs, selected, changes), [ecs, selected, changes]);
  const filter = query.trim().toLowerCase();
  const visible = ecs.services.filter((s) =>
    [s.name, s.id, ...s.containers.map((c) => c.image)].some((v) =>
      v?.toLowerCase().includes(filter),
    ),
  );
  const available = visible.filter((s) => !s.projectId);
  const all = available.length > 0 && available.every((s) => selected.has(s.name));
  const resources = ecs.resources.filter((r) =>
    [r.name, r.id, r.kind, r.detail].some((v) =>
      v?.toLowerCase().includes(resourceQuery.trim().toLowerCase()),
    ),
  );
  function toggle(names: string[], include: boolean) {
    const next = new Set(selected);
    for (const name of names)
      if (include) next.add(name);
      else next.delete(name);
    select(next);
  }
  const valid =
    scope.services.length > 0 && scope.services.length <= 100 && scope.resources.length <= 100;
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-4">
        <section className="rounded-2xl bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 p-5">
            <div className="min-w-0">
              <h3 className="break-all font-semibold">{cluster}</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                {interpolate(d.selectedCount, {
                  n: scope.services.length,
                  total: ecs.services.length,
                })}
              </p>
            </div>
            <Input
              variant="filled"
              className="h-9 min-w-0 sm:w-60"
              value={query}
              onChange={(e) => search(e.target.value)}
              placeholder={copy.search}
              aria-label={copy.search}
            />
          </div>
          <div className="flex items-center justify-between px-5 pt-3">
            <span className="text-sm font-medium">{d.servicesTitle}</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || !available.length}
              onClick={() =>
                toggle(
                  available.map((s) => s.name),
                  !all,
                )
              }
            >
              {all ? d.clearSelection : d.selectAll}
              {filter ? ` (${available.length})` : ""}
            </Button>
          </div>
          <div className="max-h-[26rem] divide-y divide-border/50 overflow-y-auto px-3 pb-3">
            {!visible.length && (
              <p className="p-6 text-center text-sm text-muted-foreground">
                {filter ? copy.noMatch : copy.empty}
              </p>
            )}
            {visible.map((s) => {
              const checked = selected.has(s.name);
              return (
                <button
                  key={s.id}
                  type="button"
                  disabled={disabled}
                  role={s.projectId ? "button" : "checkbox"}
                  aria-checked={s.projectId ? undefined : checked}
                  aria-label={
                    s.projectId
                      ? `${s.name} · ${copy.linked}`
                      : interpolate(d.selectNamedService, { name: s.name })
                  }
                  onClick={() => (s.projectId ? open(s.projectId) : toggle([s.name], !checked))}
                  className="flex w-full items-center gap-3 rounded-xl px-2 py-3.5 text-start hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {s.projectId ? (
                    <Icon name="arrow-up-right" className="size-4" />
                  ) : (
                    <Checkbox checked={checked} asButton={false} />
                  )}
                  <AppLogo
                    src="/provider-logos/aws-ecs.svg"
                    className="size-7 shrink-0 rounded-lg"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{s.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {s.containers.map((c) => c.image || c.name).join(", ") || s.launch}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {s.projectId ? copy.linked : `${s.running}/${s.desired} ${d.running}`}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
        {!!ecs.resources.length && !!scope.services.length && (
          <section className="rounded-2xl bg-card p-5">
            <h3 className="font-semibold">{copy.dataTitle}</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{copy.dataHint}</p>
            {ecs.resources.length > 5 && (
              <Input
                variant="filled"
                className="mt-3"
                value={resourceQuery}
                onChange={(e) => filterResources(e.target.value)}
                aria-label={copy.dataTitle}
                placeholder={copy.search}
              />
            )}
            <div className="mt-3 max-h-96 divide-y divide-border/50 overflow-y-auto">
              {resources.length === 0 && (
                <p className="py-4 text-sm text-muted-foreground">{copy.noMatch}</p>
              )}
              {resources.map((r) => {
                const key = resourceKey(r);
                const assigned = changes.get(key) ?? new Set(r.services);
                const current = scope.services.filter((n) => assigned.has(n));
                return (
                  <details key={key} className="group">
                    <summary className="flex cursor-pointer list-none items-center gap-3 py-3 [&::-webkit-details-marker]:hidden">
                      <AppLogo
                        src={`/provider-logos/aws-${r.kind}.svg`}
                        className="size-7 shrink-0 rounded-lg"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{r.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {providerImportLabel(r.kind)}
                          {r.detail && " · " + r.detail}
                        </span>
                      </span>
                      <span className="max-w-[38%] truncate text-xs text-muted-foreground">
                        {current.join(", ") || copy.assign}
                      </span>
                      <Icon
                        name="chevron-down"
                        className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
                      />
                    </summary>
                    <div className="mb-3 flex flex-wrap gap-2">
                      {scope.services.map((name) => (
                        <button
                          type="button"
                          key={name}
                          role="checkbox"
                          disabled={disabled}
                          aria-checked={assigned.has(name)}
                          onClick={() => {
                            const next = new Set(assigned);
                            if (next.has(name)) next.delete(name);
                            else next.add(name);
                            change(new Map(changes).set(key, next));
                          }}
                          className="inline-flex max-w-full items-center gap-2 rounded-xl bg-muted px-3 py-2 text-sm"
                        >
                          <Checkbox checked={assigned.has(name)} asButton={false} />
                          <span className="truncate">{name}</span>
                        </button>
                      ))}
                    </div>
                  </details>
                );
              })}
            </div>
          </section>
        )}
      </div>
      <aside className="min-w-0 space-y-4 lg:sticky lg:top-5">
        <div className="space-y-3 rounded-2xl bg-card p-5">
          <h3 className="font-semibold">{d.selected}</h3>
          <p className="text-sm leading-relaxed text-muted-foreground">{copy.pickHint}</p>
          <div className="space-y-2 border-t border-border/50 pt-3 text-sm">
            {[
              [d.servicesTitle, scope.services.length],
              [copy.dataTitle, scope.resources.length],
            ].map(([label, n]) => (
              <p key={label} className="flex justify-between gap-2">
                <span className="text-muted-foreground">{label}</span>
                <b className="font-medium tabular-nums">{n}</b>
              </p>
            ))}
          </div>
          {!valid && scope.services.length > 0 && (
            <p className="text-xs text-warning">{copy.limit}</p>
          )}
        </div>
        {error}
        <Button className="w-full" onClick={() => onReview(scope)} disabled={disabled || !valid}>
          {disabled && <Icon name="spinner" className="animate-spin" />}
          {copy.review}
          <Icon name="arrow-right" className="rtl:rotate-180" />
        </Button>
      </aside>
    </div>
  );
}
