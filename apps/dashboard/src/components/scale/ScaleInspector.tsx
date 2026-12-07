"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";

import { memo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/Tabs";
import { ResourceIcon } from "./ResourceIcon";
import { Note, NumberField, Section, SelectField, TextField, ToggleField } from "./InspectorFields";
import { clusterSlotRange, getClusterTopology } from "./clusterTopology";
import {
  ALGORITHMS,
  APPLICATION_TYPES,
  DATABASE_CATALOG,
  DATABASE_ENGINES,
  MAX_INSTANCES,
  REGIONS,
  RESOURCE_CATALOG,
  connectionError,
  isClusterResource,
  isDatabaseResource,
  instanceCount,
  serviceInstances,
  type ScaleDraft,
  type ScaleResource,
  type ScaleSelection,
  type ScaleService,
} from "./topology";

interface InspectorProps {
  draft: ScaleDraft;
  selection: ScaleSelection;
  onUpdate: (resource: ScaleResource) => void;
  onUpdateService: (service: ScaleService, count?: number) => void;
  onSelect: (selection: ScaleSelection) => void;
  onConnect: (source: string, target: string) => void;
  onRemoveNodes: (ids: string[]) => void;
  onRemoveEdges: (ids: string[]) => void;
  onClose: () => void;
  onMinimize?: () => void;
  onOpenCluster?: (id: string) => void;
}

function ApplicationSettings({
  service,
  draft,
  onUpdateService,
}: { service: ScaleService } & Pick<InspectorProps, "draft" | "onUpdateService">) {
  const { t } = useI18n();
  const count = serviceInstances(draft, service.id).length;
  return (
    <>
      <Section title={t.scale.application} description={t.scale.applicationDescription}>
        <TextField
          label={t.scale.applicationName}
          value={service.name}
          onChange={(name) => onUpdateService({ ...service, name })}
        />
        <SelectField
          label={t.scale.applicationType}
          value={service.applicationType}
          options={Object.keys(APPLICATION_TYPES).map((value) => ({
            value,
            label:
              value === "website"
                ? t.scale.website
                : value === "service"
                  ? t.scale.httpService
                  : "API",
          }))}
          onChange={(applicationType) =>
            onUpdateService({
              ...service,
              applicationType: applicationType as ScaleService["applicationType"],
            })
          }
        />
      </Section>
      <Section title={t.scale.horizontalScaling} description={t.scale.horizontalScalingDescription}>
        <NumberField
          label={service.autoscale ? t.scale.initialInstances : t.scale.instances}
          value={count}
          min={service.autoscale ? service.minReplicas : 1}
          max={service.autoscale ? service.maxReplicas : MAX_INSTANCES}
          onChange={(replicas) => onUpdateService(service, replicas)}
        />
        <ToggleField
          label={t.scale.autoscalingPolicy}
          description={t.scale.autoscalingDescription}
          checked={service.autoscale}
          onChange={(autoscale) =>
            onUpdateService(
              { ...service, autoscale },
              autoscale
                ? Math.max(service.minReplicas, Math.min(service.maxReplicas, count))
                : count,
            )
          }
        />
        {service.autoscale && (
          <>
            <NumberField
              label={t.scale.minimumInstances}
              value={service.minReplicas}
              min={1}
              max={service.maxReplicas}
              onChange={(minReplicas) =>
                onUpdateService({ ...service, minReplicas }, Math.max(count, minReplicas))
              }
            />
            <NumberField
              label={t.scale.maximumInstances}
              value={service.maxReplicas}
              min={service.minReplicas}
              max={MAX_INSTANCES}
              onChange={(maxReplicas) =>
                onUpdateService({ ...service, maxReplicas }, Math.min(count, maxReplicas))
              }
            />
            <NumberField
              label={t.scale.targetCpu}
              value={service.targetCpu}
              min={RESOURCE_CATALOG.service.limits.targetCpu.min}
              max={RESOURCE_CATALOG.service.limits.targetCpu.max}
              step={5}
              onChange={(targetCpu) => onUpdateService({ ...service, targetCpu })}
            />
            <Note>{t.scale.policyPreview}</Note>
          </>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t.scale.connectInstancesHint}
        </p>
      </Section>
      <Section title={t.scale.perInstanceResources}>
        <div className="grid grid-cols-2 gap-3">
          <SelectField
            label="vCPU"
            value={String(service.cpu)}
            options={RESOURCE_CATALOG.service.limits.cpu.map((cpu) => ({
              value: String(cpu),
              label: `${cpu} vCPU`,
            }))}
            onChange={(cpu) => onUpdateService({ ...service, cpu: Number(cpu) })}
          />
          <SelectField
            label={t.scale.memory}
            value={String(service.memory)}
            options={RESOURCE_CATALOG.service.limits.memory.map((memory) => ({
              value: String(memory),
              label: `${memory / 1024} GB`,
            }))}
            onChange={(memory) => onUpdateService({ ...service, memory: Number(memory) })}
          />
        </div>
        <NumberField
          label={t.scale.applicationPort}
          value={service.port}
          min={1}
          max={65535}
          onChange={(port) => onUpdateService({ ...service, port })}
        />
      </Section>
    </>
  );
}

function Configuration({
  resource,
  draft,
  onUpdate,
  onUpdateService,
}: { resource: ScaleResource } & Pick<InspectorProps, "draft" | "onUpdate" | "onUpdateService">) {
  const { t } = useI18n();
  const [showSlots, setShowSlots] = useState(false);
  const service =
    resource.kind === "service"
      ? draft.services.find((entry) => entry.id === resource.serviceId)
      : undefined;
  const cluster = isClusterResource(resource);
  const database = isDatabaseResource(resource);
  return (
    <>
      {service && (
        <ApplicationSettings service={service} draft={draft} onUpdateService={onUpdateService} />
      )}
      <Section
        title={
          resource.kind === "service"
            ? t.scale.instancePlacement
            : database
              ? cluster
                ? t.scale.cluster
                : t.scale.database
              : t.scale.general
        }
      >
        {database && (
          <>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{t.scale.engine}</span>
              <span className="text-foreground/80">{DATABASE_ENGINES[resource.kind]}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{t.scale.deployment}</span>
              <span className="text-foreground/80">
                {resource.mode === "cluster" ? t.scale.cluster : t.scale.standalone}
              </span>
            </div>
          </>
        )}
        {resource.kind !== "service" && (
          <TextField
            label={
              cluster ? t.scale.clusterName : database ? t.scale.databaseName : t.scale.resourceName
            }
            value={resource.name}
            onChange={(name) => onUpdate({ ...resource, name })}
          />
        )}
        <SelectField
          label={cluster ? t.scale.defaultRegion : t.scale.region}
          value={resource.region}
          options={REGIONS.map((region) => ({
            value: region.id,
            label: {
              "us-east-1": t.scale.virginiaUs,
              "us-west-2": t.scale.oregonUs,
              "eu-west-1": t.scale.dublinIreland,
              "ap-southeast-1": t.scale.singapore,
            }[region.id],
          }))}
          onChange={(region) => onUpdate({ ...resource, region })}
        />
      </Section>
      {database && resource.mode === "standalone" && (
        <Section title={t.scale.instanceResources}>
          <div className="grid grid-cols-2 gap-3">
            <SelectField
              label="vCPU"
              value={String(resource.cpu)}
              options={DATABASE_CATALOG[resource.kind].deployments.standalone.limits.cpu.map(
                (cpu) => ({ value: String(cpu), label: `${cpu} vCPU` }),
              )}
              onChange={(cpu) => onUpdate({ ...resource, cpu: Number(cpu) })}
            />
            <SelectField
              label={t.scale.memory}
              value={String(resource.memory)}
              options={DATABASE_CATALOG[resource.kind].deployments.standalone.limits.memory.map(
                (memory) => ({
                  value: String(memory),
                  label: `${memory / 1024} GB`,
                }),
              )}
              onChange={(memory) => onUpdate({ ...resource, memory: Number(memory) })}
            />
          </div>
          {resource.kind === "postgres" && (
            <NumberField
              label={t.scale.storageGb}
              value={resource.storage}
              min={DATABASE_CATALOG.postgres.deployments.standalone.limits.storage.min}
              max={DATABASE_CATALOG.postgres.deployments.standalone.limits.storage.max}
              step={10}
              onChange={(storage) => onUpdate({ ...resource, storage })}
            />
          )}
        </Section>
      )}
      {resource.kind === "edge" && (
        <Section title="OpenShip Edge" description={t.scale.edgeDescription}>
          <ToggleField
            label={t.scale.tlsTermination}
            description={t.scale.tlsTerminationDescription}
            checked={resource.tls}
            onChange={(tls) => onUpdate({ ...resource, tls })}
          />
          <SelectField
            label={t.scale.balancingAlgorithm}
            value={resource.algorithm}
            options={Object.keys(ALGORITHMS).map((value) => ({
              value,
              label:
                value === "round-robin"
                  ? t.scale.roundRobin
                  : value === "least-connections"
                    ? t.scale.leastConnections
                    : t.scale.ipHash,
            }))}
            onChange={(algorithm) =>
              onUpdate({ ...resource, algorithm: algorithm as keyof typeof ALGORITHMS })
            }
          />
          <TextField
            label={t.scale.healthCheckPath}
            value={resource.healthPath}
            path
            onChange={(healthPath) => onUpdate({ ...resource, healthPath })}
          />
          <NumberField
            label={t.scale.healthCheckInterval}
            value={resource.healthInterval}
            min={RESOURCE_CATALOG.edge.limits.healthInterval.min}
            max={RESOURCE_CATALOG.edge.limits.healthInterval.max}
            step={5}
            onChange={(healthInterval) => onUpdate({ ...resource, healthInterval })}
          />
          <Note>{t.scale.edgeConnectionHint}</Note>
        </Section>
      )}
      {cluster && resource.kind === "postgres" && (
        <Section title={t.scale.replication} description={t.scale.postgresReplicationDescription}>
          <div className="flex justify-between rounded-xl bg-muted/40 p-3 text-sm">
            <span className="text-muted-foreground">{t.scale.primary}</span>
            <span className="text-foreground/80">{t.scale.oneReadWrite}</span>
          </div>
          <NumberField
            label={t.scale.readReplicas}
            value={resource.replicas}
            min={DATABASE_CATALOG.postgres.deployments.cluster.limits.replicas.min}
            max={DATABASE_CATALOG.postgres.deployments.cluster.limits.replicas.max}
            onChange={(replicas) =>
              onUpdate({ ...resource, replicas, failover: replicas > 0 && resource.failover })
            }
          />
          <ToggleField
            label={t.scale.planFailover}
            description={resource.replicas ? t.scale.promoteReplica : t.scale.addReplicaForFailover}
            checked={resource.failover}
            disabled={!resource.replicas}
            onChange={(failover) => onUpdate({ ...resource, failover })}
          />
          <Note>{t.scale.replicationOrchestrationHint}</Note>
        </Section>
      )}
      {cluster && resource.kind === "redis" && (
        <Section title={t.scale.shardsAndReplicas} description={t.scale.replicasPlanned}>
          <NumberField
            label={t.scale.primaryShards}
            value={resource.shards}
            min={DATABASE_CATALOG.redis.deployments.cluster.limits.shards.min}
            max={DATABASE_CATALOG.redis.deployments.cluster.limits.shards.max}
            onChange={(shards) => onUpdate({ ...resource, shards })}
          />
          <SelectField
            label={t.scale.replicasPerShard}
            value={String(resource.replicasPerShard)}
            options={Array.from(
              {
                length:
                  DATABASE_CATALOG.redis.deployments.cluster.limits.replicasPerShard.max -
                  DATABASE_CATALOG.redis.deployments.cluster.limits.replicasPerShard.min +
                  1,
              },
              (_, index) => {
                const count =
                  DATABASE_CATALOG.redis.deployments.cluster.limits.replicasPerShard.min + index;
                return {
                  value: String(count),
                  label: interpolate(count === 1 ? t.scale.replicaCount : t.scale.replicasCount, {
                    count: String(count),
                  }),
                };
              },
            )}
            onChange={(replicas) => onUpdate({ ...resource, replicasPerShard: Number(replicas) })}
          />
          <div className="rounded-xl bg-muted/40 p-3">
            <p className="text-sm font-medium text-foreground/80">
              {interpolate(t.scale.redisNodes, { count: String(instanceCount(resource)) })}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {interpolate(t.scale.shardComposition, {
                primaries: String(resource.shards),
                replicas: String(resource.shards * resource.replicasPerShard),
              })}
            </p>
          </div>
          <Note>{t.scale.redisClusterHint}</Note>
          <Button
            variant="ghost"
            className="w-full justify-between px-0"
            aria-expanded={showSlots}
            onClick={() => setShowSlots(!showSlots)}
          >
            {t.scale.slotAllocation}
            <UiIcon name="chevron-down" className={showSlots ? "rotate-180" : ""} />
          </Button>
          {showSlots && (
            <div className="divide-y divide-border/50">
              {getClusterTopology(resource)
                .nodes.filter((node) => node.role === "primary")
                .map((member) => (
                  <div key={member.id} className="flex justify-between py-2 text-xs">
                    <span className="text-muted-foreground">
                      {interpolate(t.scale.shardNumber, { number: String(member.shard) })}
                    </span>
                    <code className="text-foreground/70">
                      {clusterSlotRange(resource, member)?.start}–
                      {clusterSlotRange(resource, member)?.end}
                    </code>
                  </div>
                ))}
            </div>
          )}
        </Section>
      )}
    </>
  );
}

function Connections({
  resource,
  draft,
  onConnect,
  onSelect,
  onRemoveEdges,
}: { resource: ScaleResource } & Pick<
  InspectorProps,
  "draft" | "onConnect" | "onSelect" | "onRemoveEdges"
>) {
  const { t } = useI18n();
  const [targetId, setTargetId] = useState("");
  const connections = draft.edges.filter(
    (edge) => edge.source === resource.id || edge.target === resource.id,
  );
  const targets = draft.nodes.filter((target) => !connectionError(draft, resource.id, target.id));
  const validTarget = targets.some((target) => target.id === targetId);
  return (
    <>
      <Section title={t.scale.connections} description={t.scale.connectionsDescription}>
        {connections.length ? (
          <div className="divide-y divide-border/50">
            {connections.map((edge) => {
              const incoming = edge.target === resource.id;
              const other = draft.nodes.find(
                (node) => node.id === (incoming ? edge.source : edge.target),
              );
              if (!other) return null;
              return (
                <div className="flex items-center gap-2 py-3" key={edge.id}>
                  {incoming ? (
                    <UiIcon
                      name="arrow-down-left"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  ) : (
                    <UiIcon
                      name="arrow-up-right"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  )}
                  <button
                    type="button"
                    className="min-w-0 flex-1 rounded text-start focus-visible:outline-2 focus-visible:outline-ring"
                    aria-label={interpolate(
                      incoming ? t.scale.editConnectionFrom : t.scale.editConnectionTo,
                      { name: other.name },
                    )}
                    onClick={() => onSelect({ type: "edge", id: edge.id })}
                  >
                    <p className="truncate text-sm text-foreground/80">{other.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {incoming ? t.scale.incoming : t.scale.outgoing}
                      {edge.enabled === false ? t.scale.disabledSuffix : ""}
                    </p>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    title={t.scale.removeConnection}
                    aria-label={interpolate(t.scale.disconnectName, { name: other.name })}
                    onClick={() => onRemoveEdges([edge.id])}
                  >
                    <UiIcon name="unplug" />
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="py-4 text-sm text-muted-foreground">{t.scale.noConnections}</p>
        )}
      </Section>
      {resource.kind !== "postgres" && resource.kind !== "redis" && (
        <Section title={t.scale.addConnection}>
          <SelectField
            label={t.scale.destination}
            value={validTarget ? targetId : ""}
            options={targets.map((target) => ({
              value: target.id,
              label: target.name,
            }))}
            onChange={setTargetId}
          />
          <Button
            variant="outline"
            className="w-full"
            disabled={!validTarget}
            onClick={() => {
              onConnect(resource.id, targetId);
              setTargetId("");
            }}
          >
            <UiIcon name="plus" />
            {t.scale.connect}
          </Button>
          {!targets.length && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t.scale.addDestinationHint}
            </p>
          )}
        </Section>
      )}
    </>
  );
}

function ResourceInspector({ resource, ...props }: InspectorProps & { resource: ScaleResource }) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"configuration" | "connections">("configuration");
  const connections = props.draft.edges.filter(
    (edge) => edge.source === resource.id || edge.target === resource.id,
  ).length;
  const siblings =
    resource.kind === "service" ? serviceInstances(props.draft, resource.serviceId) : [];
  return (
    <>
      <Tabs
        tabs={[
          { key: "configuration", label: t.scale.configuration },
          { key: "connections", label: t.scale.connections, count: connections },
        ]}
        value={tab}
        onChange={setTab}
        className="px-1"
      />
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-5">
        {isClusterResource(resource) && props.onOpenCluster && (
          <Button
            variant="outline"
            className="w-full justify-between"
            onClick={() => props.onOpenCluster?.(resource.id)}
          >
            {t.scale.openCluster}
            <UiIcon name="arrow-up-right" />
          </Button>
        )}
        {tab === "configuration" ? (
          <Configuration resource={resource} {...props} />
        ) : (
          <Connections resource={resource} {...props} />
        )}
        <div className="space-y-2 border-t border-border/50 pt-5">
          <Button
            variant="ghost"
            className="w-full justify-start text-muted-foreground hover:text-danger"
            onClick={() => props.onRemoveNodes([resource.id])}
          >
            <UiIcon name="trash" />
            {resource.kind === "service" ? t.scale.removeInstance : t.scale.removeResource}
          </Button>
          {siblings.length > 1 && (
            <Button
              variant="ghost"
              className="w-full justify-start text-muted-foreground hover:text-danger"
              onClick={() => props.onRemoveNodes(siblings.map((node) => node.id))}
            >
              <UiIcon name="trash" />
              {t.scale.removeApplication}
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

export default memo(function ScaleInspector(props: InspectorProps) {
  const { t } = useI18n();
  const resource =
    props.selection?.type === "node"
      ? props.draft.nodes.find((node) => node.id === props.selection?.id)
      : undefined;
  if (!resource) return null;
  return (
    <aside
      className="scale-resource-tone flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      data-kind={resource.kind}
      aria-label={t.scale.resourceConfiguration}
    >
      <div className="flex shrink-0 items-center gap-3 p-5">
        <div className="scale-resource-icon flex size-10 shrink-0 items-center justify-center rounded-xl">
          <ResourceIcon kind={resource.kind} className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-foreground">{resource.name}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {resource.kind === "service"
              ? t.scale.applicationInstance
              : isClusterResource(resource)
                ? interpolate(t.scale.clusterKind, { name: DATABASE_ENGINES[resource.kind] })
                : resource.kind === "edge"
                  ? "OpenShip Edge"
                  : resource.kind === "postgres"
                    ? t.scale.postgresDatabase
                    : t.scale.redisDatabase}
          </p>
        </div>
        <div className="flex shrink-0 items-center">
          {props.onMinimize && (
            <Button
              variant="ghost"
              size="icon"
              onClick={props.onMinimize}
              aria-label={t.scale.minimizeInspector}
              title={t.scale.minimizePanel}
            >
              <UiIcon name="chevron-up" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={props.onClose}
            aria-label={t.scale.closeInspector}
            title={t.scale.closePanel}
          >
            <UiIcon name="close" />
          </Button>
        </div>
      </div>
      <ResourceInspector key={resource.id} resource={resource} {...props} />
    </aside>
  );
});
