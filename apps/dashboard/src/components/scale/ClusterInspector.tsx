"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";

import { memo } from "react";
import { Button } from "@/components/ui/button";
import { Section, SelectField, TextField } from "./InspectorFields";
import { ResourceIcon } from "./ResourceIcon";
import {
  DATABASE_CATALOG,
  REGIONS,
  type ClusterResource,
  type ReplicationMode,
  type ScaleSelection,
} from "./topology";
import {
  canRemoveClusterMember,
  clusterConnectionError,
  clusterReplicationModes,
  clusterSlotRange,
  getClusterTopology,
  setReplicationMode,
  setReplicationSource,
  type ClusterMember,
} from "./clusterTopology";

interface ClusterInspectorProps {
  cluster: ClusterResource;
  selection: ScaleSelection;
  onChange: (update: (cluster: ClusterResource) => ClusterResource) => void;
  onSelect: (selection: ScaleSelection) => void;
  onRemoveNodes: (ids: string[]) => void;
  onConfigure: () => void;
  onClose: () => void;
  onMinimize?: () => void;
}

function ReplicationSettings({
  cluster,
  member,
  onChange,
}: {
  cluster: ClusterResource;
  member: ClusterMember;
  onChange: ClusterInspectorProps["onChange"];
}) {
  const { t } = useI18n();
  const topology = getClusterTopology(cluster);
  const incoming = topology.edges.find((edge) => edge.target === member.id);
  const source = topology.nodes.find((node) => node.id === incoming?.source);
  const modes = source ? clusterReplicationModes(cluster, source) : [];
  const withoutIncoming = {
    ...topology,
    edges: topology.edges.filter((edge) => edge.target !== member.id),
  };
  const sources = topology.nodes.filter(
    (node) => !clusterConnectionError(cluster, withoutIncoming, node.id, member.id),
  );
  return (
    <Section
      title={t.scale.replication}
      description={
        cluster.kind === "postgres"
          ? t.scale.postgresSourceDescription
          : t.scale.redisSourceDescription
      }
    >
      <SelectField
        label={t.scale.replicationSource}
        value={incoming?.source ?? ""}
        options={[
          { value: "", label: t.scale.notConnected },
          ...sources.map((node) => ({ value: node.id, label: node.name })),
        ]}
        onChange={(source) =>
          onChange((current) => setReplicationSource(current, member.id, source))
        }
      />
      {incoming && modes.length > 1 && (
        <SelectField
          label={t.scale.replicationMode}
          value={incoming.mode}
          options={modes.map((mode) => ({
            value: mode,
            label: mode === "sync" ? t.scale.synchronous : t.scale.asynchronous,
          }))}
          onChange={(mode) =>
            onChange((current) => setReplicationMode(current, member.id, mode as ReplicationMode))
          }
        />
      )}
      {incoming && (
        <>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {incoming.mode === "sync" ? t.scale.syncDescription : t.scale.asyncDescription}
          </p>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => onChange((current) => setReplicationSource(current, member.id, ""))}
          >
            <UiIcon name="unplug" />
            {t.scale.disconnectReplication}
          </Button>
        </>
      )}
      {!incoming && (
        <p className="text-xs leading-relaxed text-warning">{t.scale.chooseSourceHint}</p>
      )}
    </Section>
  );
}

export default memo(function ClusterInspector(props: ClusterInspectorProps) {
  const { t } = useI18n();
  const { cluster, selection, onChange, onSelect } = props;
  const topology = getClusterTopology(cluster);
  const member =
    selection?.type === "node"
      ? topology.nodes.find((node) => node.id === selection.id)
      : undefined;
  const connection =
    selection?.type === "edge"
      ? topology.edges.find((edge) => edge.id === selection.id)
      : undefined;
  const replica = connection
    ? topology.nodes.find((node) => node.id === connection.target)
    : undefined;
  if (!member && !replica) return null;
  const slots = member ? clusterSlotRange(cluster, member) : null;
  const downstream = member ? topology.edges.filter((edge) => edge.source === member.id) : [];
  const updateMember = (patch: Partial<Pick<ClusterMember, "name" | "region">>) =>
    onChange((current) => {
      const topology = getClusterTopology(current);
      return {
        ...current,
        topology: {
          ...topology,
          nodes: topology.nodes.map((node) =>
            node.id === member?.id ? { ...node, ...patch } : node,
          ),
        },
      };
    });
  return (
    <aside
      className="scale-resource-tone flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      data-kind={cluster.kind}
      aria-label={
        member ? t.scale.clusterMemberConfiguration : t.scale.replicationConnectionConfiguration
      }
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border/50 p-5">
        <div className="scale-resource-icon flex size-10 shrink-0 items-center justify-center rounded-xl">
          {member ? (
            <ResourceIcon kind={cluster.kind} className="size-5" />
          ) : (
            <UiIcon name="git-branch" className="size-5" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-foreground">
            {member?.name ?? t.scale.replicationConnection}
          </h2>
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {cluster.name} ·{" "}
            {member
              ? member.role === "primary"
                ? cluster.kind === "redis"
                  ? t.scale.shardPrimary
                  : t.scale.primary
                : cluster.kind === "postgres"
                  ? t.scale.readReplica
                  : t.scale.replicas
              : replica?.name}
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
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-5">
        {member && (
          <>
            <Section title={t.scale.member}>
              <TextField
                label={t.scale.memberName}
                value={member.name}
                onChange={(name) => updateMember({ name })}
              />
              <SelectField
                label={t.scale.region}
                value={member.region}
                options={REGIONS.map((region) => ({
                  value: region.id,
                  label: {
                    "us-east-1": t.scale.virginiaUs,
                    "us-west-2": t.scale.oregonUs,
                    "eu-west-1": t.scale.dublinIreland,
                    "ap-southeast-1": t.scale.singapore,
                  }[region.id],
                }))}
                onChange={(region) => updateMember({ region })}
              />
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t.scale.access}</span>
                <span className="text-foreground/80">
                  {DATABASE_CATALOG[cluster.kind].deployments.cluster.roles[member.role].access ===
                  "read-write"
                    ? t.scale.readWrite
                    : t.scale.readOnly}
                </span>
              </div>
              {slots && (
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t.scale.hashSlots}</span>
                  <span className="tabular-nums text-foreground/80">
                    {slots.start}–{slots.end}
                  </span>
                </div>
              )}
            </Section>
            {member.role === "replica" && (
              <ReplicationSettings cluster={cluster} member={member} onChange={onChange} />
            )}
            {(member.role === "primary" || downstream.length > 0) && (
              <Section title={t.scale.downstreamReplicas}>
                {downstream.length ? (
                  <div className="divide-y divide-border/50">
                    {downstream.map((edge) => {
                      const target = topology.nodes.find((node) => node.id === edge.target)!;
                      return (
                        <div key={edge.id} className="flex items-center gap-2 py-2">
                          <button
                            type="button"
                            className="min-w-0 flex-1 rounded-lg text-start"
                            onClick={() => onSelect({ type: "node", id: target.id })}
                          >
                            <p className="truncate text-sm text-foreground/80">{target.name}</p>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {edge.mode === "sync" ? t.scale.synchronous : t.scale.asynchronous}
                            </p>
                          </button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={interpolate(t.scale.configureReplicationTo, {
                              name: target.name,
                            })}
                            onClick={() => onSelect({ type: "edge", id: edge.id })}
                          >
                            <UiIcon name="arrow-up-right" />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t.scale.noDownstreamReplicas}
                  </p>
                )}
              </Section>
            )}
          </>
        )}
        {replica && <ReplicationSettings cluster={cluster} member={replica} onChange={onChange} />}
        <div className="space-y-2 border-t border-border/50 pt-5">
          <Button variant="ghost" className="w-full justify-start" onClick={props.onConfigure}>
            <UiIcon name="sliders" />
            {t.scale.clusterSettings}
          </Button>
          {member && canRemoveClusterMember(cluster, member) && (
            <Button
              variant="ghost"
              className="w-full justify-start text-muted-foreground hover:text-danger"
              onClick={() => props.onRemoveNodes([member.id])}
            >
              <UiIcon name="trash" />
              {cluster.kind === "redis" ? t.scale.removeShard : t.scale.removeReplica}
            </Button>
          )}
        </div>
      </div>
    </aside>
  );
});
