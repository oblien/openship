"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import {
  discoveryKey,
  isProviderProjectKind,
  maxRelatedResources,
  providerImportLabel,
  type ApplicationSuggestion,
  type DiscoveryGraph,
  type DiscoveryResource,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { ResourceTopologyPreview } from "@/components/topology/ResourceTopologyPreview";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/Checkbox";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Tabs } from "@/components/ui/Tabs";
import {
  defaultMembers,
  discoveryChoice,
  discoveryTopology,
  eligible,
  projectMatches,
  type DiscoveryChoice,
} from "./provider-discovery-model";
import { ImportResourceLogo } from "./ImportResourceLogo";

export function DiscoveryGroup({
  app: initial,
  graph,
  disabled,
  back,
  review,
}: {
  app: ApplicationSuggestion;
  graph: DiscoveryGraph;
  disabled: boolean;
  back: () => void;
  review: (choice: DiscoveryChoice) => void;
}) {
  const { t } = useI18n();
  const { accountDiscovery: c, linked, discover } = t.migration;
  const [added, setAdded] = useState<DiscoveryResource[]>([]);
  const app = useMemo(
    () => (added.length ? { ...initial, members: [...initial.members, ...added] } : initial),
    [initial, added],
  );
  const [primary, setPrimary] = useState(app.primary);
  const [selected, select] = useState(() => defaultMembers(app, app.primary));
  const [view, setView] = useState<"list" | "map">("list");
  const choice = discoveryChoice(app, primary, selected);
  const [query, search] = useState("");
  const [limit, show] = useState(8);
  const matches = useMemo(() => projectMatches(graph, selected), [graph, selected]);
  const candidates = useMemo(() => {
    const term = query.trim().toLowerCase();
    const existing = new Set(app.members.map(discoveryKey));
    return [...graph.nodes.values()]
      .filter(
        (n) =>
          !n.projectId &&
          eligible(primary, n) &&
          !existing.has(discoveryKey(n)) &&
          (!term ||
            [n.name, n.id, providerImportLabel(n.kind), n.region, n.group?.name].some((value) =>
              value?.toLowerCase().includes(term),
            )),
      )
      .map((node) => ({ node, rank: matches.match(node).rank }))
      .sort(
        (a, b) =>
          b.rank - a.rank ||
          b.node.priority - a.node.priority ||
          a.node.name.localeCompare(b.node.name),
      );
  }, [graph, matches, app, primary, query]);
  const atLimit = (node: DiscoveryResource) =>
    node.service ? choice.services.length >= 100 : choice.related.length >= maxRelatedResources;
  const build = useCallback(
    () =>
      discoveryTopology(
        {
          ...app,
          members: app.members.filter((node) => selected.has(discoveryKey(node))),
          edges: matches.edges,
        },
        c.inferred,
      ),
    [app, c.inferred, matches, selected],
  );
  const recommended = !primary.projectId
    ? (app.members.find((node) => isProviderProjectKind(node.kind) && !node.projectId) ??
      (choice.related.length < maxRelatedResources ? matches.soleDeployment : undefined))
    : undefined;
  function reason(node: DiscoveryResource) {
    const { neighbor, group } = matches.match(node);
    if (neighbor) {
      const { edge, peer } = neighbor;
      return [edge.inferred && c.inferred, edge.label, peer.name].filter(Boolean).join(" · ");
    }
    if (group) return c[group.by] + " · " + group.name;
    return undefined;
  }
  function choosePrimary(next: DiscoveryResource) {
    if (next === primary || next.projectId || !isProviderProjectKind(next.kind)) return;
    const included = app.members.includes(next);
    if (!included) setAdded([...added, next]);
    setPrimary(next);
    select(
      defaultMembers(included ? app : { ...app, members: [...app.members, next] }, next, selected),
    );
  }
  const priced = app.members.filter((n) => selected.has(discoveryKey(n)) && n.monthlyUsd != null);
  const usd = (amount: number) => "$" + amount.toFixed(2);
  const total = priced.reduce((sum, n) => sum + n.monthlyUsd!, 0);
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
      <section className="min-w-0 rounded-2xl bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4 pb-3">
          <button
            type="button"
            onClick={back}
            disabled={disabled}
            className="flex min-w-0 items-center gap-2 font-semibold"
          >
            <Icon name="arrow-left" className="size-4 shrink-0 rtl:rotate-180" />
            <span className="truncate">{app.name}</span>
          </button>
          <Tabs
            tabs={[
              { key: "list", label: linked.resources, count: selected.size },
              { key: "map", icon: "topology", label: discover.topology },
            ]}
            size="sm"
            variant="pills"
            value={view}
            onChange={setView}
            ariaLabel={discover.viewLabel}
          />
        </div>
        <p className="px-5 pb-2 text-sm leading-relaxed text-muted-foreground">{c.mapping}</p>
        {view === "map" ? (
          <ResourceTopologyPreview
            fitOnOpen
            build={build}
            title={discover.topology}
            hint={linked.graphHint}
            summary={[choice.name, interpolate(c.resources, { count: selected.size })].join(" · ")}
            status={c.preview}
            describe={(node) => ({
              label: node.name,
              hint: node.description,
              ariaLabel: node.name,
            })}
          />
        ) : (
          <div className="divide-y divide-border/50 px-5 pb-2">
            {app.members.map((node) => {
              const key = discoveryKey(node);
              const checked = selected.has(key);
              const allowed = eligible(primary, node);
              const match = reason(node);
              return (
                <button
                  key={key}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  title={node.id}
                  disabled={
                    disabled ||
                    !!primary.projectId ||
                    node === primary ||
                    !!node.projectId ||
                    !allowed ||
                    (!checked && atLimit(node))
                  }
                  onClick={() => {
                    const next = new Set(selected);
                    if (checked) next.delete(key);
                    else next.add(key);
                    select(next);
                  }}
                  className="flex w-full items-center gap-3 py-4 text-start enabled:hover:bg-muted/30 disabled:cursor-default"
                >
                  {allowed && !node.projectId ? (
                    <Checkbox checked={checked} asButton={false} />
                  ) : (
                    <span className="size-4 shrink-0" />
                  )}
                  <ImportResourceLogo kind={node.kind} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{node.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {[providerImportLabel(node.kind), node.region].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="max-w-[38%] text-end text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {node.projectId
                      ? linked.linked
                      : node === primary
                        ? c.primary
                        : !allowed
                          ? node.kind === "ecs"
                            ? c.separate
                            : linked.dataTitle
                          : (match ?? (added.includes(node) ? c.manual : node.status))}
                    {node.monthlyUsd != null && (
                      <span className="mt-0.5 block tabular-nums">{usd(node.monthlyUsd)}</span>
                    )}
                  </span>
                </button>
              );
            })}
            {!primary.projectId && (candidates.length > 0 || query) && (
              <details className="py-4">
                <DisclosureSummary
                  className="text-sm font-medium"
                  valueLabel={candidates.length || undefined}
                >
                  {c.add}
                </DisclosureSummary>
                <div className="mt-3 grid gap-1">
                  <Input
                    type="search"
                    variant="filled"
                    placeholder={linked.search}
                    aria-label={linked.search}
                    value={query}
                    onChange={(event) => {
                      search(event.target.value);
                      show(8);
                    }}
                  />
                  {!candidates.length && (
                    <span className="p-2 text-sm text-muted-foreground">{linked.noMatch}</span>
                  )}
                  {candidates.slice(0, limit).map(({ node, rank }) => (
                    <button
                      type="button"
                      key={discoveryKey(node)}
                      title={node.id}
                      disabled={disabled || atLimit(node)}
                      className="flex min-w-0 items-center gap-3 rounded-xl p-2 text-start enabled:hover:bg-muted/40 disabled:opacity-50"
                      onClick={() => {
                        show(8);
                        setAdded([...added, node]);
                        select(new Set(selected).add(discoveryKey(node)));
                        search("");
                      }}
                    >
                      <ImportResourceLogo kind={node.kind} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{node.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {[providerImportLabel(node.kind), node.region]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      {rank > 0 && (
                        <span className="max-w-[38%] text-end text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {reason(node)}
                        </span>
                      )}
                      <Icon name="plus" className="size-4 shrink-0" />
                    </button>
                  ))}
                  {candidates.length > limit && (
                    <Button size="sm" variant="ghost" onClick={() => show(limit + 16)}>
                      {c.more}
                    </Button>
                  )}
                </div>
              </details>
            )}
          </div>
        )}
      </section>
      <aside className="min-w-0 space-y-4 lg:sticky lg:top-5">
        <div className="space-y-3 rounded-2xl bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="discovery-primary" className="text-sm font-medium">
              {c.primary}
            </label>
            {recommended === primary && (
              <span className="rounded-full bg-success-bg px-2 py-1 text-xs text-success">
                {c.recommended}
              </span>
            )}
          </div>
          <CustomSelect
            id="discovery-primary"
            variant="filled"
            disabled={disabled || !!primary.projectId}
            value={discoveryKey(primary)}
            options={app.members
              .filter((n) => isProviderProjectKind(n.kind) && (!n.projectId || n === primary))
              .map((n) => ({
                value: discoveryKey(n),
                label: n.name,
                description: [
                  n === recommended && c.recommended,
                  providerImportLabel(n.kind),
                  n.region,
                ]
                  .filter(Boolean)
                  .join(" · "),
              }))}
            onChange={(key) => {
              const next = app.members.find((n) => discoveryKey(n) === key);
              if (next) choosePrimary(next);
            }}
          />
          {recommended && recommended !== primary && (
            <button
              type="button"
              className="flex w-full items-center gap-2 text-start text-xs text-muted-foreground hover:text-foreground"
              disabled={disabled}
              onClick={() => choosePrimary(recommended)}
            >
              <Icon name="arrow-right" className="size-3.5 shrink-0 rtl:rotate-180" />
              <span className="truncate">
                {c.recommended} · {recommended.name}
              </span>
            </button>
          )}
          <p className="text-sm leading-relaxed text-muted-foreground">
            {interpolate(c.hint, { limit: maxRelatedResources })}
          </p>
          {primary.kind === "ecs" && <p className="text-xs text-muted-foreground">{c.picker}</p>}
        </div>
        <section className="space-y-2 rounded-2xl bg-card p-5">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">{discover.selected}</span>
            <span className="text-muted-foreground">
              {interpolate(c.resources, { count: selected.size })}
            </span>
          </div>
          <h4 className="border-t border-border/60 pt-3 text-sm font-medium">{c.monthly}</h4>
          <p className="text-xl font-semibold tabular-nums">{priced.length ? usd(total) : "—"}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {interpolate(c.rate, { count: priced.length, total: selected.size })}
          </p>
          <Link
            className="inline-flex items-center gap-1 text-sm hover:underline"
            href="/billing/providers"
            target="_blank"
            rel="noopener noreferrer"
          >
            {c.billing}
            <Icon name="arrow-up-right" className="size-3.5" />
          </Link>
        </section>
        <Button
          className="w-full"
          disabled={disabled || !isProviderProjectKind(primary.kind)}
          onClick={() => review(choice)}
        >
          {disabled ? (
            <Icon name="spinner" className="animate-spin" />
          ) : (
            <Icon name="arrow-right" className="rtl:rotate-180" />
          )}
          {primary.projectId
            ? linked.manage
            : primary.kind === "ecs"
              ? discover.chooseProject
              : linked.review}
        </Button>
      </aside>
    </div>
  );
}
