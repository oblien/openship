"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";

import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { ResourceIcon } from "./ResourceIcon";
import { getClusterTopology } from "./clusterTopology";
import {
  DATABASE_ENGINES,
  REGIONS,
  isDatabaseKind,
  isDatabaseResource,
  isClusterResource,
  type ScaleResource,
  type ScaleService,
} from "./topology";

export type ScaleFlowNode = Node<
  {
    resource: ScaleResource;
    service?: ScaleService;
    onOpenCluster?: (id: string) => void;
  },
  "resource"
>;

export const ResourceNode = memo(function ResourceNode({
  data,
  selected,
  isConnectable,
}: NodeProps<ScaleFlowNode>) {
  const { t } = useI18n();
  const { resource, service, onOpenCluster } = data;
  const cluster = isClusterResource(resource);
  const topology = cluster ? getClusterTopology(resource) : null;
  const primaries = topology?.nodes.filter((member) => member.role === "primary").length ?? 0;
  const replicas = topology?.nodes.filter((member) => member.role === "replica").length ?? 0;
  const unconnected = replicas - new Set(topology?.edges.map((edge) => edge.target)).size;
  const regions = new Set(
    topology ? topology.nodes.map((member) => member.region) : [resource.region],
  );
  const regionLabel =
    regions.size > 1
      ? t.scale.multiRegion
      : {
          "us-east-1": t.scale.usEast,
          "us-west-2": t.scale.usWest,
          "eu-west-1": t.scale.euWest,
          "ap-southeast-1": t.scale.asiaPacific,
        }[REGIONS.find((region) => regions.has(region.id))?.id ?? "us-east-1"];
  return (
    <div
      className="scale-resource-tone scale-resource-node relative w-[260px] rounded-2xl border p-4 text-start"
      data-kind={resource.kind}
      data-selected={selected}
      data-cluster={cluster || undefined}
    >
      <Handle type="target" position={Position.Left} id="in" isConnectable={isConnectable} />
      <div className="flex items-start gap-3">
        <div className="scale-resource-icon flex size-9 shrink-0 items-center justify-center rounded-xl">
          <ResourceIcon kind={resource.kind} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground" title={resource.name}>
            {resource.name}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {resource.kind === "service" && service
              ? interpolate(t.scale.applicationInstanceNumber, {
                  type:
                    service.applicationType === "website"
                      ? t.scale.website
                      : service.applicationType === "service"
                        ? t.scale.httpService
                        : "API",
                  number: String(resource.ordinal),
                })
              : isDatabaseKind(resource.kind)
                ? cluster
                  ? interpolate(t.scale.clusterKind, { name: DATABASE_ENGINES[resource.kind] })
                  : DATABASE_ENGINES[resource.kind]
                : resource.kind === "edge"
                  ? "OpenShip Edge"
                  : t.scale.application}
          </p>
        </div>
      </div>
      {resource.kind === "edge" && (
        <div className="mt-3 flex items-center justify-between text-xs">
          <span className="text-muted-foreground">{t.scale.loadBalancing}</span>
          <span className="text-foreground/80">
            {resource.algorithm === "round-robin"
              ? t.scale.roundRobin
              : resource.algorithm === "least-connections"
                ? t.scale.leastConnections
                : t.scale.ipHash}
          </span>
        </div>
      )}
      {resource.kind === "service" && service && (
        <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {service.cpu} vCPU · {service.memory / 1024} GB
          </span>
          <span className="font-mono">:{service.port}</span>
        </div>
      )}
      {isDatabaseResource(resource) && resource.mode === "standalone" && (
        <div className="mt-3 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">{t.scale.standalone}</span>
            <span className="text-foreground/80">
              {resource.cpu} vCPU · {resource.memory / 1024} GB
            </span>
          </div>
          {resource.kind === "postgres" && (
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">{t.scale.storage}</span>
              <span className="text-foreground/80">{resource.storage} GB</span>
            </div>
          )}
        </div>
      )}
      {topology && (
        <div className="scale-cluster-composition mt-3 overflow-hidden rounded-xl border">
          <dl className="grid grid-cols-2 gap-2 p-2">
            {[
              {
                label: resource.kind === "redis" ? t.scale.primaryShards : t.scale.primary,
                count: primaries,
              },
              {
                label: resource.kind === "redis" ? t.scale.replicas : t.scale.readReplicas,
                count: replicas,
              },
            ].map(({ label, count }) => (
              <div key={label} className="flex flex-col rounded-lg bg-background/70 px-2.5 py-2">
                <dt className="mt-0.5 text-[11px] text-muted-foreground">{label}</dt>
                <dd className="order-first text-lg font-medium tabular-nums leading-6 text-foreground">
                  {count}
                </dd>
              </div>
            ))}
          </dl>
          <div className="flex items-center gap-1.5 border-t border-border/50 px-3 py-2 text-[11px] text-muted-foreground">
            <UiIcon name="git-branch" className="size-3 shrink-0" />
            <span>
              {interpolate(
                topology.edges.length === 1
                  ? t.scale.replicationLinkWithCount
                  : t.scale.replicationLinksWithCount,
                { count: String(topology.edges.length) },
              )}
            </span>
            {unconnected > 0 && (
              <span className="ms-auto text-warning">
                {interpolate(t.scale.unconnectedCount, { count: String(unconnected) })}
              </span>
            )}
          </div>
        </div>
      )}
      <div className="mt-3 flex items-center gap-1.5 border-t border-border/50 pt-3 text-xs text-muted-foreground/70">
        <UiIcon name="map-pin" className="size-3" />
        <span>{regionLabel}</span>
        {resource.kind === "edge" && (
          <span className="ms-auto inline-flex items-center gap-1">
            <UiIcon name="shield-check" className="size-3" />
            {resource.tls ? "HTTPS" : t.scale.externalTls}
          </span>
        )}
        {resource.kind === "service" && <span className="ms-auto">{t.scale.stateless}</span>}
        {topology && (
          <span className="ms-auto inline-flex items-center gap-1 tabular-nums">
            <UiIcon name="layers" className="size-3" />
            {interpolate(t.scale.resourceMembers, { count: String(topology.nodes.length) })}
          </span>
        )}
      </div>
      {cluster && onOpenCluster && (
        <button
          type="button"
          className="scale-open-cluster nodrag nopan mt-3 flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium transition-colors"
          aria-label={interpolate(t.scale.openNamedCluster, { name: resource.name })}
          onClick={(event) => {
            event.stopPropagation();
            onOpenCluster(resource.id);
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {t.scale.openCluster}
          <UiIcon name="arrow-up-right" className="size-3.5" />
        </button>
      )}
      {resource.kind !== "postgres" && resource.kind !== "redis" && (
        <Handle type="source" position={Position.Right} id="out" isConnectable={isConnectable} />
      )}
    </div>
  );
});
