"use client";

import { useCallback, useState } from "react";
import {
  type ecsComposeDraft,
  estimateAwsCompose,
  providerImportLabel,
  type EcsInspection as Cluster,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { AppLogo } from "@/components/AppLogo";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { AwsTopologyPreview, awsPreviewLayout } from "@/components/topology/AwsTopologyPreview";
import { Tabs } from "@/components/ui/Tabs";
import { importTopology, resourceKey } from "./ecs-import-model";

export function EcsReview({ ecs }: { ecs: Cluster }) {
  const { t } = useI18n();
  const { discover: d, linked: copy } = t.migration;
  const [view, setView] = useState<"services" | "topology">("services");
  const build = useCallback(
    (narrow: boolean) => {
      const graph = importTopology(ecs);
      for (const node of graph.nodes) {
        node.layoutWidth = awsPreviewLayout.width;
        if (narrow) node.layoutColumn = node.deliveryService === "ecs" ? 0 : 1;
      }
      return graph;
    },
    [ecs],
  );
  return (
    <section className="min-w-0 rounded-2xl bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4">
        <h3 className="font-semibold">{copy.resources}</h3>
        <Tabs
          tabs={[
            { key: "services", label: d.servicesTitle, count: ecs.services.length },
            { key: "topology", icon: "topology", label: d.topology },
          ]}
          size="sm"
          variant="pills"
          value={view}
          onChange={setView}
          ariaLabel={d.viewLabel}
        />
      </div>
      {view === "topology" ? (
        <AwsTopologyPreview
          build={build}
          title={d.topology}
          hint={copy.graphHint}
          summary={copy.dataHint}
          status="AWS"
          describe={(node) => ({
            label: node.name,
            hint: node.deliveryService?.toUpperCase() ?? "",
            ariaLabel: node.name,
          })}
        />
      ) : (
        <div className="divide-y divide-border/50 px-5 pb-2">
          {ecs.services.map((s) => (
            <details key={s.id} className="group">
              <summary className="flex cursor-pointer list-none items-center gap-3 py-4 [&::-webkit-details-marker]:hidden">
                <AppLogo src="/provider-logos/aws-ecs.svg" className="size-7 shrink-0 rounded-lg" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{s.name}</span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {[s.launch, s.cpu && s.cpu / 1024 + " vCPU", s.memory && s.memory + " MiB"]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">
                  {s.running}/{s.desired} {d.running}
                </span>
                <Icon
                  name="chevron-down"
                  className="size-4 text-muted-foreground group-open:rotate-180"
                />
              </summary>
              <div className="mb-4 space-y-3 break-words rounded-xl bg-muted/40 p-4 text-xs leading-relaxed [overflow-wrap:anywhere]">
                {s.revision && <p className="text-muted-foreground">{s.revision}</p>}
                {s.containers.map((c) => (
                  <div key={c.name} className="space-y-1">
                    <p className="font-medium">
                      {c.name}
                      {c.image && " · " + c.image}
                    </p>
                    {c.ports.length > 0 && (
                      <p>
                        {d.ports} · {c.ports.join(", ")}
                      </p>
                    )}
                    {c.variables.length > 0 && (
                      <p>
                        {d.env} · {c.variables.join(", ")}
                      </p>
                    )}
                  </div>
                ))}
                {!!s.dependsOn.length && <p>Service Connect · {s.dependsOn.join(", ")}</p>}
                {s.routes.map((r, index) => (
                  <div key={index}>
                    <p>
                      {r.target} → {r.container}:{r.port}
                    </p>
                    {r.rules.map((rule) => (
                      <p key={rule} className="text-muted-foreground">
                        {rule}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            </details>
          ))}
          {ecs.resources.map((r) => (
            <div key={resourceKey(r)} className="flex items-center gap-3 py-4">
              <AppLogo
                src={`/provider-logos/aws-${r.kind}.svg`}
                className="size-7 shrink-0 rounded-lg"
              />
              <div className="min-w-0 flex-1">
                <p className="break-all text-sm font-medium">{r.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {providerImportLabel(r.kind)} · {r.detail || r.status}
                </p>
                <p className="mt-1 break-words text-xs text-muted-foreground">
                  {d.inUseBy} {r.services.join(", ")}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function ComposeDraftSummary({
  draft,
  region,
}: {
  draft: ReturnType<typeof ecsComposeDraft>;
  region?: string;
}) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const estimate = estimateAwsCompose(draft.compose, { builds: 0, minutes: 0, region });
  const blocked = !!draft.issues.length || !!draft.configurationIssue;
  return (
    <div className="space-y-3 text-sm">
      <p className="leading-relaxed text-muted-foreground">{copy.draftHint}</p>
      {blocked ? (
        <p className="break-words text-warning">
          {draft.configurationIssue || copy.cannotConvert + " " + draft.issues.join(", ")}
        </p>
      ) : (
        <>
          <div className="space-y-2">
            {Object.entries(draft.compose.services).map(([name, service]) => (
              <div
                key={name}
                className="flex flex-wrap items-baseline justify-between gap-1 text-xs"
              >
                <span className="break-all font-medium">{name}</span>
                <span className="text-muted-foreground">
                  {service.replicas} × {(service.cpu ?? 256) / 1024} vCPU · {service.memory} MiB
                </span>
              </div>
            ))}
          </div>
          {!!draft.adjustments.length && (
            <p className="break-words text-xs leading-5 text-warning">
              {interpolate(copy.adjustments, { names: draft.adjustments.join(", ") })}
            </p>
          )}
          <div className="space-y-1 border-t border-border/50 pt-3">
            <p className="text-xs text-muted-foreground">{copy.estimate}</p>
            <p className="text-lg font-semibold tabular-nums">
              ${estimate.low.toFixed(2)}–${estimate.high.toFixed(2)}
            </p>
            <p className="text-xs leading-5 text-muted-foreground">{copy.rateHint}</p>
          </div>
        </>
      )}
    </div>
  );
}
