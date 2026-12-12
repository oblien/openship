"use client";

import { projectEnvironmentHref } from "@/context/project-environments";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { projectTabLink } from "@/hooks/useProjectTabNavigation";
import { useSearchParams } from "next/navigation";
import {
  awsComposePublic,
  awsComposePrimaryDomain,
  awsComposeRoutes,
  awsComposeRoutingIssue,
  changedAwsRoutes,
  estimateAwsCompose,
  type AwsComposeOptions,
  type AwsComposeOverride,
  type AwsComposeRoute,
} from "@repo/core";
import type { HostingDomains } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Switch } from "@/components/ui/Switch";
import { AwsComposeServiceIcon } from "@/components/import-project/aws/AwsComposeSummary";
import { AwsComposeRouteFields } from "@/components/import-project/aws/AwsComposeRouteFields";
import { composePort, privateComposeRoute, publicComposeRoute } from "@/context/deployment/aws/compose";
import { awsComposeEditor, routingProgress } from "@/lib/aws/compose-editor";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { projectsApi } from "@/lib/api/projects";
import { getApiErrorMessage } from "@/lib/api/client";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";

function label(route?: Partial<AwsComposeRoute>) {
  return route?.path
    ? [
        route.hostnames?.join(", ") || "Shared address",
        route.path + " → :" + route.port,
        route.healthPath && "Health check " + route.healthPath,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Private";
}

type Draft = {
  deploymentId: string;
  live: AwsComposeRoute[];
  saved: AwsComposeRoute[];
  plan: AwsComposeOptions;
  service?: string;
  submitted?: boolean;
};

function publicCost(plan: AwsComposeOptions) {
  const { low, high } = estimateAwsCompose(plan);
  const base = estimateAwsCompose({
    ...plan,
    services: Object.fromEntries(
      Object.entries(plan.services).map(([name, service]) => [
        name,
        { ...service, path: undefined },
      ]),
    ),
  });
  return "$" + (low - base.low).toFixed(2) + "–$" + (high - base.high).toFixed(2);
}

export type RoutingEditor = { editRoute(service?: string): void };

export function AwsComposeRoutes({
  ref,
  plan,
  site,
}: {
  ref?: Ref<RoutingEditor>;
  plan: AwsComposeOptions;
  site?: HostingDomains;
}) {
  const { id, projectData, servicesData, domainsData, setProjectData } = useProjectSettings();
  const search = useSearchParams();
  const [draft, setDraft] = useState<Draft>();
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const operation = projectData.lifecycleOperation;
  const status = routingProgress(operation);
  const running = status === "running";
  const expired = status === "expired";
  const busy = submitting || running;
  const live = draft?.live ?? projectData.activeAwsRoutes;
  const saved = draft?.saved ?? awsComposeRoutes(plan);
  const current = draft?.plan ?? plan;
  const routes = awsComposeRoutes(current);
  const pending = changedAwsRoutes(saved, live);
  const changed = changedAwsRoutes(routes, live);
  const entries = Object.entries(current.services).filter(
    ([, choice]) => choice.target === "fargate",
  );
  const first = !live?.length && !!routes.length;
  const last = !!live?.length && !routes.length;
  const accessChange = first || last;
  const sharedPrimary = site?.primaryHostname && site.aliases.includes(site.primaryHostname) &&
    awsComposePrimaryDomain(current, [site.primaryHostname]);
  const issue = awsComposeRoutingIssue(current) ?? (
    routes.length && site?.defaultAddressDisabled && !sharedPrimary
      ? "Keep the primary domain on the shared route or restore the default address."
      : undefined
  );
  const restarting = [...changed].filter(
    (name) =>
      routes.find((r) => r.name === name)?.port !== live?.find((r) => r.name === name)?.port,
  );
  const detached = live
    ?.flatMap((r) => r.hostnames ?? [])
    .filter((host) => !routes.some((route) => route.hostnames?.includes(host)));
  const deploymentId = projectData.activeDeploymentId;

  function start(service?: string) {
    if (!deploymentId || busy) return;
    setDraft({
      deploymentId,
      live: projectData.activeAwsRoutes ?? [],
      saved: awsComposeRoutes(plan),
      plan,
      service,
    });
    setConfirmed(false);
    setError("");
  }

  // The address card opens the same editor, keeping any unsaved route edits.
  const section = useRef<HTMLElement>(null);
  useImperativeHandle(ref, () => ({
    editRoute(service) {
      if (busy || !deploymentId) return;
      if (!draft) start(service);
      else setDraft({ ...draft, service });
      requestAnimationFrame(() => section.current?.scrollIntoView?.({ block: "start" }));
    },
  }));

  useEffect(() => {
    if (search?.get("edit") !== "routing" || !deploymentId || busy) return;
    start(search.get("service") ?? undefined);
    const url = new URL(window.location.href);
    url.searchParams.delete("edit");
    url.searchParams.delete("service");
    window.history.replaceState(null, "", url);
  }, [search, deploymentId, busy]);

  // Confirmation belongs to the exact connected domains that were reviewed.
  useEffect(() => {
    if (last) setConfirmed(false);
  }, [last, site?.revision]);

  // The project provider follows the operation across tabs and refreshes the shared cache.
  // Keep a failed edit available for retry, including the ports the user entered.
  useEffect(() => {
    if (draft?.submitted && !operation) setDraft(undefined);
  }, [draft, operation]);

  function change(name: string, patch: Partial<AwsComposeOverride>) {
    if (!draft) return;
    setError("");
    setConfirmed(false);
    setDraft({
      ...draft,
      plan: {
        ...current,
        services: {
          ...current.services,
          [name]: { ...current.services[name]!, ...patch },
        },
      },
    });
  }

  function containerPort(name: string) {
    const row = servicesData?.services.find((s) => s.name === name);
    return row && composePort({ ...row, ports: row.ports ?? [] });
  }

  // Host and path travel together. The listening port and health probe belong
  // to the destination app. Swapping two public routes preserves both URLs.
  function moveRoute(from: string, to: string) {
    if (!draft || from === to) return;
    const source = current.services[from]!;
    const target = current.services[to]!;
    const services = { ...current.services };
    services[from] =
      target.path !== undefined
        ? { ...source, path: target.path, hostnames: target.hostnames }
        : { ...source, ...privateComposeRoute };
    services[to] = {
      ...target,
      path: source.path,
      hostnames: source.hostnames,
      port: target.port ?? containerPort(to),
    };
    setDraft({ ...draft, service: to, plan: { ...current, services } });
    setConfirmed(false);
    setError("");
  }

  async function save() {
    if (!draft || busy || issue) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await projectsApi.updateHostingRoutes(id, {
        deploymentId: draft.deploymentId,
        live: draft.live,
        saved: draft.saved,
        routes,
        confirmPublicAccessChange: accessChange && confirmed,
        distributionRevision: site?.revision,
      });
      if (result.queued) {
        setDraft({ ...draft, submitted: true });
        setProjectData((prev) => prev.id === id && prev.activeDeploymentId === draft.deploymentId
          ? {
              ...prev,
              lifecycleOperation: {
                kind: "routing", status: "running", progress: "Applying routing changes…",
                checkedAt: new Date().toISOString(),
              },
            }
          : prev);
        invalidateProjectCaches(id);
      } else setDraft(undefined);
    } catch (cause) {
      setError(getApiErrorMessage(cause, "Could not update routing."));
      invalidateProjectCaches(id);
    } finally {
      setSubmitting(false);
    }
  }

  const editing = !!draft && !busy;
  const failed = operation?.kind === "routing" && operation.status === "failed";
  const waitingForDomains = last && !site && !failed && !expired;
  const byService = draft?.service;
  if (byService) entries.sort(([a], [b]) => Number(b === byService) - Number(a === byService));
  return (
    <section ref={section} className="@container rounded-2xl bg-card px-5">
      <div className="flex flex-wrap items-center justify-between gap-3 py-4">
        <div className="min-w-0 flex-1 basis-60 space-y-1">
          <h2 className="text-sm font-semibold">Public HTTPS</h2>
          <p className="text-sm text-muted-foreground">
            {!entries.length
              ? "This stack has no always-running app to receive web traffic."
              : editing
                ? "Choose which apps receive web traffic. Keep one shared route at /."
                : routes.length
                  ? "Route requests by hostname and path to a container port."
                  : "Choose an app to publish. Use the included HTTPS address or connect a domain."}
          </p>
        </div>
        {!!entries.length &&
          !busy &&
          !editing &&
          (deploymentId ? (
            <Button size="sm" onClick={() => start()}>
              <Icon name="route" />
              {routes.length ? "Edit routing" : "Set up routing"}
            </Button>
          ) : (
            <Button asChild size="sm">
              <Link href={awsComposeEditor(id, "routing")}>
                <Icon name="route" />
                Set up routing
              </Link>
            </Button>
          ))}
      </div>
      {busy && (
        <div
          role="status"
          className="mb-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm"
        >
          <Icon name="spinner" className="size-4 shrink-0 animate-spin" />
          {running && domainsData?.error
            ? "Waiting for an update from AWS. Retrying…"
            : (running && operation?.progress) || "Applying routing changes…"}
        </div>
      )}
      {!busy && pending.size > 0 && (
        <div className="mb-3 rounded-xl bg-warning-bg px-4 py-3 text-sm text-warning" role="status">
          Saved changes are pending. Review them here to apply only the routing changes.
        </div>
      )}
      <ul className="divide-y divide-border/50 border-t border-border/50 empty:hidden">
        {entries.map(([name, service]) => {
          const previous = live?.find((route) => route.name === name);
          const row = servicesData?.services.find((s) => s.name === name);
          const enabled = service.path !== undefined;
          const port = containerPort(name);
          const aliases = [...new Set([...(site?.aliases ?? []), ...(service.hostnames ?? [])])];
          return (
            <li key={name} className="space-y-3 py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <span className="inline-flex min-w-0 items-center gap-2.5 font-medium">
                  <AwsComposeServiceIcon service={service} />
                  {row && !editing ? (
                    <Link
                      {...projectTabLink(id, projectEnvironmentHref(id, "services", row.id))}
                      className="truncate hover:underline"
                    >
                      {name}
                    </Link>
                  ) : (
                    name
                  )}
                </span>
                {editing ? (
                  <label className="inline-flex items-center gap-2.5 text-xs text-muted-foreground">
                    {enabled ? "Public HTTPS" : "Private"}
                    <Switch
                      ariaLabel={"Public HTTPS for " + name}
                      checked={enabled}
                      onChange={(on) => change(
                        name, on ? publicComposeRoute(name, awsComposePublic(current), port) : privateComposeRoute,
                      )}
                    />
                  </label>
                ) : (
                  <div className="min-w-0 text-end text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {pending.has(name) && !busy && <div>Live · {label(previous)}</div>}
                    <span
                      className={(busy ? previous?.path : service.path) ? "text-foreground" : ""}
                    >
                      {pending.has(name) && !busy && "Saved · "}
                      {label(busy ? previous : service)}
                    </span>
                  </div>
                )}
              </div>
              {editing && enabled && (
                <>
                  <AwsComposeRouteFields
                    value={service}
                    change={(patch) => change(name, patch)}
                    destination={
                      entries.length > 1 && (
                        <div className="min-w-0 space-y-1.5 text-sm">
                          <span>Destination</span>
                          <CustomSelect
                            variant="filled"
                            aria-label={"Destination for " + name}
                            value={name}
                            onChange={(next) => moveRoute(name, next)}
                            options={entries.map(([value, target]) => ({
                              value,
                              label: value,
                              description:
                                value === name
                                  ? "Current destination"
                                  : target.path !== undefined
                                    ? "Swap with " +
                                      (target.hostnames?.join(", ") ?? "") +
                                      target.path
                                    : "Move this route and make " + name + " private",
                            }))}
                          />
                        </div>
                      )
                    }
                  />
                  {aliases.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">
                        Use the shared address or select dedicated domains.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant={!service.hostnames ? "default" : "secondary"}
                          aria-pressed={!service.hostnames}
                          onClick={() => change(name, { hostnames: undefined })}
                        >
                          Shared address
                        </Button>
                        {aliases.map((host) => {
                          const selected = service.hostnames?.includes(host);
                          const hosts = selected
                            ? service.hostnames!.filter((h) => h !== host)
                            : [...(service.hostnames ?? []), host];
                          return (
                            <Button
                              key={host}
                              size="sm"
                              variant={selected ? "default" : "secondary"}
                              aria-label={"Route " + host + " to " + name}
                              aria-pressed={!!selected}
                              className="max-w-full"
                              onClick={() =>
                                change(name, { hostnames: hosts.length ? hosts : undefined })
                              }
                            >
                              {selected && <Icon name="check" />}
                              <span className="truncate">{host}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
      {(error || (!busy && (failed || expired))) && (
        <p role="alert" className="pb-3 text-sm text-destructive">
          {error ||
            (failed
              ? operation.error
              : "The last update was interrupted. Check the routes and retry.")}
        </p>
      )}
      {editing && (
        <div className="space-y-3 border-t border-border/50 py-4 text-sm">
          {issue ? (
            <p role="alert" className="text-warning">
              {issue}
            </p>
          ) : (
            <>
              {accessChange && (
                <div className="space-y-2 rounded-xl bg-muted p-3">
                  <p className="font-medium">
                    {first ? "Enable public HTTPS" : "Make this project private"}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {first
                      ? "CloudFront serves HTTPS. One internal load balancer routes traffic to all public apps in this project. Setup takes several minutes and adds an estimated " +
                        publicCost(current) +
                        " per month at US East rates. Actual charges vary with region and traffic."
                      : "AWS removes the public address and load balancer. OpenShip removes the DNS records it manages. Remove manual DNS records yourself."}
                  </p>
                  {waitingForDomains && (
                    <p className="text-xs text-muted-foreground">
                      Waiting for the connected domain list…
                    </p>
                  )}
                  {last && !!site?.aliases.length && (
                    <p className="break-words text-xs">{site.aliases.join(", ")}</p>
                  )}
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={confirmed}
                      onCheckedChange={setConfirmed}
                      disabled={waitingForDomains}
                    />
                    {first
                      ? "I approve these AWS charges."
                      : "Remove public access for all domains."}
                  </label>
                </div>
              )}
              {!last && !!detached?.length && (
                <p className="break-words text-warning">
                  {detached.join(", ")} will use the shared routes.
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {restarting.length
                  ? "AWS may restart tasks for " +
                    restarting.join(", ") +
                    ". It reuses the current images and skips build and migration jobs."
                  : "AWS updates the load balancer while your apps keep running."}
              </p>
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setDraft(undefined);
                setError("");
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={save}
              disabled={
                !!issue ||
                (accessChange && !confirmed) ||
                waitingForDomains ||
                (!changed.size && !pending.size && !failed && !expired)
              }
            >
              {last ? "Make private" : "Save routes"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
