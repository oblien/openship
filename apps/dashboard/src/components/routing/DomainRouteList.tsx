"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

interface RouteListProps<T extends { id: string }> {
  routes: T[];
  primaryId?: string;
  onAdd: () => string;
  onRemove: (id: string) => void;
  title?: (route: T) => string | undefined;
  summary: (route: T) => string;
  target: (route: T) => string;
  rowAction?: (route: T) => ReactNode;
  editor: (route: T, actions?: ReactNode) => ReactNode;
  hideHeader?: boolean;
  allowRemoveAll?: boolean;
  children?: ReactNode;
}

function RouteRow({
  multiple,
  expanded,
  toggle,
  title,
  subtitle,
  actions,
  children,
}: {
  multiple: boolean;
  expanded: boolean;
  toggle: () => void;
  title: string;
  subtitle: string;
  actions: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const visible = !multiple || expanded;
  // Keep unfinished hostnames and provider selections when another route opens.
  const [visited, setVisited] = useState(visible);
  useEffect(() => {
    if (visible) setVisited(true);
  }, [visible]);
  return (
    <div className={multiple ? "overflow-hidden rounded-xl bg-background/60" : undefined}>
      {multiple && (
        <div className="flex items-center gap-2 px-4 py-2.5">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={toggle}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-start focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Icon
              name="chevron-down"
              className={`size-4 shrink-0 text-muted-foreground transition-transform ${expanded ? "" : "-rotate-90"}`}
            />
            <span className="min-w-0">
              <span className="block break-words text-sm font-semibold [overflow-wrap:anywhere]">
                {title}
              </span>
              <span title={subtitle} className="block truncate text-sm text-muted-foreground">
                {subtitle}
              </span>
            </span>
          </button>
          {actions}
        </div>
      )}
      <div
        id={id}
        hidden={!visible}
        className={multiple ? "border-t border-border/40 p-4" : undefined}
      >
        {(visited || visible) && children}
      </div>
    </div>
  );
}

/** The same keyed domain editors and add/remove controls serve both port routes and hosted aliases. */
export function DomainRouteList<T extends { id: string }>({
  routes,
  primaryId,
  title,
  target,
  summary,
  editor,
  rowAction,
  onAdd,
  onRemove,
  hideHeader,
  allowRemoveAll,
  children,
}: RouteListProps<T>) {
  const { t } = useI18n();
  const w = t.widgets.routing.publicEndpoints;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const multiple = routes.length > 1;
  function add() {
    const id = onAdd();
    setExpanded(new Set([id]));
  }
  const addButton = (
    <Button
      type="button"
      size={hideHeader ? "icon" : "sm"}
      variant={hideHeader ? "secondary" : "default"}
      onClick={add}
      aria-label={w.addDomain}
      title={w.addDomain}
    >
      <Icon name="plus" className="size-4" />
      {!hideHeader && w.addDomain}
    </Button>
  );
  function removeButton(id: string, showLabel = false) {
    return (
      <Button
        type="button"
        size={showLabel ? "sm" : "icon"}
        variant="ghost"
        onClick={() => onRemove(id)}
        aria-label={w.remove}
        title={w.remove}
      >
        <Icon name="trash" className="size-4" />
        {showLabel && <span className="hidden sm:inline">{w.remove}</span>}
      </Button>
    );
  }
  if (!routes.length)
    return allowRemoveAll ? (
      <Button type="button" variant="secondary" className="w-full" onClick={add}>
        <Icon name="plus" className="size-4" />
        {w.addDomain}
      </Button>
    ) : null;
  return (
    <div className={hideHeader ? "space-y-3" : "overflow-hidden rounded-2xl bg-card"}>
      {!hideHeader && (
        <div className="flex items-center gap-3 border-b border-border/40 px-5 py-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted">
            <Icon name="globe" className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold">{w.domain}</h3>
            <p className="text-sm text-muted-foreground">
              {multiple
                ? interpolate(w.domainsRouted, { count: String(routes.length) })
                : w.accessibleWhere}
            </p>
          </div>
          {addButton}
        </div>
      )}
      <div className={hideHeader ? "space-y-3" : "space-y-4 p-5"}>
        {routes.map((route, index) => {
          const isOpen = expanded.has(route.id);
          return (
            <RouteRow
              key={route.id}
              multiple={multiple}
              expanded={isOpen}
              title={
                title?.(route) ??
                (route.id === primaryId
                  ? w.primaryDomain
                  : interpolate(w.domainN, { n: String(index + 1) }))
              }
              subtitle={isOpen ? target(route) : summary(route)}
              toggle={() =>
                setExpanded((previous) => {
                  const next = new Set(previous);
                  if (next.has(route.id)) next.delete(route.id);
                  else next.add(route.id);
                  return next;
                })
              }
              actions={
                <>
                  {rowAction?.(route)}
                  {removeButton(route.id, true)}
                </>
              }
            >
              {editor(
                route,
                !multiple && (allowRemoveAll || hideHeader) ? (
                  <>
                    {allowRemoveAll && removeButton(route.id)}
                    {hideHeader && addButton}
                  </>
                ) : undefined,
              )}
            </RouteRow>
          );
        })}
        {hideHeader && multiple && (
          <Button type="button" variant="ghost" size="sm" onClick={add}>
            <Icon name="plus" className="size-4" />
            {w.addDomain}
          </Button>
        )}
        {children}
      </div>
    </div>
  );
}
