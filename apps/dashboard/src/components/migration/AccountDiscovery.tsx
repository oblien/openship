"use client";

import { useMemo, useState } from "react";
import {
  discoveryGraph,
  discoveryKey,
  isProviderProjectKind,
  providerImportLabel,
  suggestApplications,
  type ApplicationSuggestion,
} from "@repo/core";
import { Tabs } from "@/components/ui/Tabs";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { ImportResourceLogo } from "./ImportResourceLogo";
import { DiscoveryGroup } from "./DiscoveryGroup";
import { projectMatches, type DiscoveryChoice } from "./provider-discovery-model";
import type { AccountScan } from "./useAccountDiscovery";

export function AccountDiscovery({
  scan,
  account,
  disabled,
  stop,
  restart,
  retryScope,
  review,
}: {
  scan: AccountScan;
  account: string;
  disabled: boolean;
  stop: () => void;
  restart: () => void;
  retryScope: (scope: string) => void;
  review: (choice: DiscoveryChoice) => void;
}) {
  const { t } = useI18n();
  const { accountDiscovery: c, linked } = t.migration;
  const [query, search] = useState("");
  const [region, filter] = useState("");
  const [selected, choose] = useState<ApplicationSuggestion>();
  const [limit, show] = useState(25);
  const [view, setView] = useState<"suggestions" | "inventory">();
  const graph = useMemo(() => discoveryGraph(scan.pages), [scan.pages]);
  const suggestions = useMemo(
    () =>
      selected
        ? []
        : suggestApplications(graph).filter(
            (app) => isProviderProjectKind(app.primary.kind) && !app.primary.projectId,
          ),
    [graph, selected],
  );
  // Inventory can lead to an unambiguous app, never to an import of the
  // reference itself. A shared resource cannot choose between its consumers.
  const mode = view ?? (suggestions.length ? "suggestions" : "inventory");
  const apps = useMemo<ApplicationSuggestion[]>(() => {
    if (selected) return [];
    if (mode === "suggestions") return suggestions;
    return [...graph.nodes.values()]
      .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
      .map((primary) => ({
        id: discoveryKey(primary),
        primary,
        name: primary.name,
        by: "resource",
        members: [primary],
        edges: [],
      }));
  }, [graph, suggestions, selected, mode]);
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return apps.filter(
      (app) =>
        (!region || app.members.some((n) => (n.region ?? "global") === region)) &&
        (!term ||
          app.name.toLowerCase().includes(term) ||
          app.members.some((n) =>
            [n.name, n.id, n.detail, providerImportLabel(n.kind)].some((field) =>
              field?.toLowerCase().includes(term),
            ),
          )),
    );
  }, [apps, query, region]);
  const scopes = scan.pages.map((p) => p.scope).sort();
  const incomplete = scan.pages.filter((p) => p.issues.length);
  const issueCount = scan.issues.length + incomplete.reduce((n, p) => n + p.issues.length, 0);
  const count = graph.nodes.size;
  if (selected)
    return (
      <DiscoveryGroup
        key={selected.id}
        app={selected}
        graph={graph}
        disabled={disabled}
        back={() => choose(undefined)}
        review={review}
      />
    );
  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0" role="status">
            <h3 className="truncate font-semibold">{account}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {interpolate(c.progress, {
                count,
                done: scan.pages.length,
                total: scan.total || "…",
              })}
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={
              scan.running
                ? stop
                : () => {
                    filter("");
                    search("");
                    show(25);
                    restart();
                  }
            }
          >
            <Icon
              name={scan.running ? "spinner" : "refresh"}
              className={scan.running ? "animate-spin" : ""}
            />
            {scan.running ? c.stop : linked.refresh}
          </Button>
        </div>
        {scan.running && (
          <div className="h-1 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: (100 * scan.pages.length) / (scan.total || 1) + "%" }}
            />
          </div>
        )}
        {issueCount > 0 && (
          <details className="rounded-xl bg-warning-bg px-4 py-3 text-sm">
            <DisclosureSummary className="text-warning" valueLabel={issueCount}>
              {c.partial}
            </DisclosureSummary>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{c.partialHint}</p>
            <ul className="mt-2 max-h-56 divide-y divide-border/50 overflow-auto text-xs">
              {scan.issues.map((issue) => (
                <li key={issue.source} className="py-2">
                  {issue.source} · {c[issue.reason]}
                </li>
              ))}
              {incomplete.map(({ scope, issues }) => (
                <li key={scope} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="space-y-1">
                    <p className="font-medium">{scope}</p>
                    {issues.map((issue) => (
                      <p key={issue.source} className="text-muted-foreground">
                        {issue.source !== scope && issue.source + " · "}
                        {c[issue.reason]}
                      </p>
                    ))}
                    {scan.failedRetry === scope && <p role="alert">{c.retryFailed}</p>}
                  </div>
                  {!scan.running && issues.some((issue) => issue.reason !== "limit") && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={disabled || !!scan.retrying}
                      aria-label={t.migration.platform.source.retry + " " + scope}
                      onClick={() => retryScope(scope)}
                    >
                      {scan.retrying === scope ? (
                        <Icon name="spinner" className="animate-spin" />
                      ) : (
                        <Icon name="refresh" />
                      )}
                      {t.migration.platform.source.retry}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      {(!scan.running || count > 0) && (
        <section className="rounded-2xl bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 p-5">
            <Tabs
              tabs={[
                { key: "suggestions", label: c.results, count: suggestions.length },
                { key: "inventory", label: c.all, count },
              ]}
              variant="pills"
              size="sm"
              value={mode}
              onChange={(value) => {
                setView(value);
                show(25);
              }}
              ariaLabel={c.results}
            />
            <div className="grid w-full min-w-0 gap-2 sm:w-auto sm:grid-cols-[11rem_14rem]">
              <CustomSelect
                variant="filled"
                aria-label={c.regions}
                value={region}
                options={[
                  { value: "", label: c.regions },
                  ...scopes.map((value) => ({ value, label: value })),
                ]}
                onChange={(v) => {
                  filter(v);
                  show(25);
                }}
              />
              <Input
                type="search"
                variant="filled"
                placeholder={linked.search}
                aria-label={linked.search}
                value={query}
                onChange={(e) => {
                  search(e.target.value);
                  show(25);
                }}
              />
            </div>
          </div>
          {mode === "inventory" && count > 0 && !scan.running && !suggestions.length && (
            <p className="px-5 pt-4 text-sm text-muted-foreground">{c.noSuggestions}</p>
          )}
          {!filtered.length && (
            <p className="p-10 text-center text-sm text-muted-foreground">
              {mode === "suggestions" && !suggestions.length
                ? c.noSuggestions
                : count
                  ? linked.noMatch
                  : linked.empty}
            </p>
          )}
          <div className="divide-y divide-border/50 px-4">
            {filtered.slice(0, limit).map((app) => {
              const resource = app.primary;
              const workload = isProviderProjectKind(resource.kind);
              const matched =
                !workload && !resource.projectId
                  ? projectMatches(graph, new Set([app.id])).soleDeployment
                  : undefined;
              const selectable = workload || matched || resource.projectId;
              return (
                <button
                  type="button"
                  key={app.id}
                  disabled={disabled || !!scan.retrying || !selectable}
                  onClick={() => {
                    if (resource.projectId)
                      return review({
                        name: resource.name,
                        primary: resource,
                        services: [],
                        related: [],
                      });
                    if (matched)
                      choose({
                        ...app,
                        name: matched.name,
                        primary: matched,
                        members: [matched, resource],
                      });
                    else if (workload) choose(app);
                  }}
                  className="flex w-full items-center gap-3 rounded-xl px-1 py-4 text-start enabled:hover:bg-muted/40 disabled:cursor-default"
                >
                  <ImportResourceLogo kind={app.primary.kind} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{app.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {[
                        ...(app.by === "resource" ? [] : [c[app.by], app.primary.name]),
                        providerImportLabel(app.primary.kind),
                        app.primary.region ?? "global",
                        ...app.members
                          .filter((n) => n !== app.primary)
                          .slice(0, 3)
                          .map((n) => n.name),
                      ].join(" · ")}
                    </span>
                  </span>
                  {(app.primary.projectId || !workload || mode === "suggestions") && (
                    <span className="max-w-[40%] truncate text-xs text-muted-foreground">
                      {app.primary.projectId
                        ? linked.linked
                        : matched
                          ? interpolate(c.partOf, { name: matched.name })
                          : !workload
                            ? c.supporting
                            : interpolate(c.resources, { count: app.members.length })}
                    </span>
                  )}
                  {selectable && (
                    <Icon name="arrow-right" className="size-4 shrink-0 rtl:rotate-180" />
                  )}
                </button>
              );
            })}
          </div>
          {filtered.length > limit && (
            <div className="p-4 text-center">
              <Button variant="secondary" size="sm" onClick={() => show(limit + 25)}>
                {c.more}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
