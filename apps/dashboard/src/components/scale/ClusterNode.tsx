"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";

import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { ResourceIcon } from "./ResourceIcon";
import { REGIONS, type DatabaseKind } from "./topology";
import type { ClusterMember } from "./clusterTopology";

export type ClusterFlowNode = Node<
  {
    member: ClusterMember;
    kind: DatabaseKind;
    connected: boolean;
    slots: { start: number; end: number } | null;
  },
  "clusterMember"
>;

export const ClusterNode = memo(function ClusterNode({
  data: { member, kind, connected, slots },
  selected,
  isConnectable,
}: NodeProps<ClusterFlowNode>) {
  const { t } = useI18n();
  const primary = member.role === "primary";
  return (
    <div
      className="scale-resource-tone scale-resource-node w-[224px] rounded-2xl border p-4 text-start"
      data-kind={kind}
      data-selected={selected}
    >
      {!primary && (
        <Handle type="target" position={Position.Left} id="in" isConnectable={isConnectable} />
      )}
      <div className="flex items-center gap-2.5">
        <div className="scale-resource-icon flex size-8 shrink-0 items-center justify-center rounded-lg">
          <ResourceIcon kind={kind} className="size-4" />
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground" title={member.name}>
            {member.name}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {primary ? t.scale.primaryReadWrite : t.scale.replicaReadOnly}
          </p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
        <UiIcon name="git-branch" className="size-3 shrink-0" />
        {slots ? (
          <span className="tabular-nums">
            {interpolate(t.scale.slotsRange, {
              start: String(slots.start),
              end: String(slots.end),
            })}
          </span>
        ) : (
          <span>
            {primary
              ? t.scale.replicationSource
              : connected
                ? t.scale.streamingReplication
                : t.scale.noReplicationSource}
          </span>
        )}
      </div>
      <div className="mt-3 flex items-center gap-1.5 border-t border-border/50 pt-3 text-xs text-muted-foreground/70">
        <UiIcon name="map-pin" className="size-3" />
        <span>
          {
            {
              "us-east-1": t.scale.usEast,
              "us-west-2": t.scale.usWest,
              "eu-west-1": t.scale.euWest,
              "ap-southeast-1": t.scale.asiaPacific,
            }[member.region as "us-east-1" | "us-west-2" | "eu-west-1" | "ap-southeast-1"]
          }
        </span>
        {!primary && !connected && (
          <span className="ms-auto text-warning">{t.scale.unconnected}</span>
        )}
      </div>
      {(primary || kind === "postgres") && (
        <Handle type="source" position={Position.Right} id="out" isConnectable={isConnectable} />
      )}
    </div>
  );
});
