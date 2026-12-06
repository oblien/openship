"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DismissiblePopover } from "@/components/ui/Popover";
import { ResourceIcon } from "./ResourceIcon";
import {
  DATABASE_CATALOG,
  DATABASE_ENGINES,
  DATABASE_KINDS,
  availableClusterAdditions,
  instanceCount,
  type ClusterAddition,
  type ClusterResource,
  type DatabaseKind,
  type DatabaseMode,
  type ResourceKind,
} from "./topology";

function ClusterMenu({
  cluster,
  onAdd,
}: {
  cluster: ClusterResource;
  onAdd: (kind: ClusterAddition) => void;
}) {
  const { t } = useI18n();
  const choices = availableClusterAdditions(cluster);
  const labels = {
    "add-replica": [t.scale.addReplica, t.scale.addReplicaDescription],
    "add-shard": [t.scale.addShard, t.scale.addShardDescription],
    "add-replica-per-shard": [t.scale.addReplicaPerShard, t.scale.addReplicaPerShardDescription],
  };
  return choices.map((choice) => (
    <button
      type="button"
      key={choice.id}
      aria-label={labels[choice.id][0]}
      disabled={choice.disabled}
      className="flex w-full items-center gap-3 rounded-xl p-3 text-start transition-colors hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-40"
      onClick={() => onAdd(choice.id)}
    >
      <UiIcon name="plus" className="size-4 shrink-0 text-muted-foreground" />
      <span>
        <span className="block text-sm font-medium text-foreground">{labels[choice.id][0]}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          {choice.disabledReason
            ? interpolate(t.scale.limitReached, {
                count: String(cluster.kind === "postgres" ? 8 : choice.id === "add-shard" ? 12 : 2),
                name:
                  choice.id === "add-shard"
                    ? t.scale.primaryShards.toLowerCase()
                    : choice.id === "add-replica"
                      ? t.scale.readReplicas.toLowerCase()
                      : t.scale.replicasPerShard.toLowerCase(),
              })
            : choice.id === "add-shard"
              ? cluster.kind === "redis"
                ? interpolate(
                    cluster.replicasPerShard === 1
                      ? t.scale.onePrimaryWithReplica
                      : t.scale.onePrimaryWithReplicas,
                    { count: String(cluster.replicasPerShard) },
                  )
                : labels[choice.id][1]
              : choice.id === "add-replica-per-shard"
                ? cluster.kind === "redis"
                  ? interpolate(t.scale.oneNewReplicaPerShard, { count: String(cluster.shards) })
                  : labels[choice.id][1]
                : labels[choice.id][1]}
        </span>
      </span>
    </button>
  ));
}

export function ResourceMenu({
  onAdd,
}: {
  onAdd: (kind: ResourceKind, mode?: DatabaseMode) => void;
}) {
  const { t } = useI18n();
  const [database, setDatabase] = useState<DatabaseKind | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const previousDatabase = useRef<DatabaseKind | null>(null);
  const rowClass =
    "scale-palette-item scale-resource-tone flex w-full items-center gap-3 rounded-xl border p-3 text-start transition-colors";

  useEffect(() => {
    if (database) {
      previousDatabase.current = database;
      viewRef.current
        ?.querySelector<HTMLButtonElement>("[data-choice]")
        ?.focus({ preventScroll: true });
    } else if (previousDatabase.current) {
      viewRef.current
        ?.querySelector<HTMLButtonElement>(`[data-kind="${previousDatabase.current}"]`)
        ?.focus({ preventScroll: true });
    }
  }, [database]);

  const resourceButton = (
    kind: "edge" | "service",
    title = kind === "edge" ? "OpenShip Edge" : t.scale.application,
  ) => (
    <button
      type="button"
      className={rowClass}
      data-kind={kind}
      key={kind}
      onClick={() => onAdd(kind)}
    >
      <span className="scale-resource-icon flex size-9 shrink-0 items-center justify-center rounded-lg">
        <ResourceIcon kind={kind} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{title}</span>
        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
          {kind === "edge" ? t.scale.edgePaletteDescription : t.scale.servicePaletteDescription}
        </span>
      </span>
      <UiIcon name="plus" className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );

  if (database)
    return (
      <div ref={viewRef}>
        <button
          type="button"
          className="mb-1 flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-sm font-medium text-foreground hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
          aria-label={t.scale.backToNodeTypes}
          onClick={() => setDatabase(null)}
        >
          <UiIcon name="chevron-left" className="size-4 text-muted-foreground rtl:rotate-180" />
          {DATABASE_ENGINES[database]}
        </button>
        <div className="space-y-2" role="group" aria-label={DATABASE_ENGINES[database]}>
          {(Object.keys(DATABASE_CATALOG[database].deployments) as DatabaseMode[]).map((mode) => {
            const Icon = mode === "standalone" ? "database" : "layers";
            return (
              <button
                key={mode}
                type="button"
                className={rowClass}
                data-kind={database}
                data-choice={mode}
                aria-label={interpolate(
                  mode === "standalone"
                    ? t.scale.addStandaloneDatabase
                    : t.scale.addDatabaseCluster,
                  { name: DATABASE_ENGINES[database] },
                )}
                onClick={() => onAdd(database, mode)}
              >
                <span className="scale-resource-icon flex size-9 shrink-0 items-center justify-center rounded-lg">
                  <UiIcon name={Icon} className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">
                    {mode === "standalone" ? t.scale.standalone : t.scale.cluster}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {mode === "standalone"
                      ? t.scale.oneDatabaseInstance
                      : database === "postgres"
                        ? t.scale.primaryWithReadReplicas
                        : t.scale.shardsWithReplicas}
                  </span>
                </span>
                <UiIcon name="plus" className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            );
          })}
        </div>
      </div>
    );

  return (
    <div ref={viewRef} className="space-y-2">
      {resourceButton("edge")}
      {resourceButton("service")}
      <div className="space-y-2 pt-2" role="group" aria-label={t.scale.databases}>
        <div className="px-1 pb-0.5 text-xs font-medium text-muted-foreground">
          {t.scale.databases}
        </div>
        {DATABASE_KINDS.map((kind) => (
          <button
            type="button"
            key={kind}
            className={rowClass}
            data-kind={kind}
            aria-label={interpolate(t.scale.chooseDeployment, { name: DATABASE_ENGINES[kind] })}
            onClick={() => setDatabase(kind)}
          >
            <span className="scale-resource-icon flex size-9 shrink-0 items-center justify-center rounded-lg">
              <ResourceIcon kind={kind} className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">
                {DATABASE_ENGINES[kind]}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {kind === "postgres" ? t.scale.relationalDatabase : t.scale.inMemoryStore}
              </span>
            </span>
            <UiIcon
              name="chevron-right"
              className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
            />
          </button>
        ))}
      </div>
    </div>
  );
}

interface ScaleToolbarProps {
  inert?: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canAdd: boolean;
  hasNodes: boolean;
  onAdd: (kind: ResourceKind, mode?: DatabaseMode) => void;
  onUndo: () => void;
  onRedo: () => void;
  onLayout: () => void;
  onExport: () => void;
  onReset: () => void;
  cluster?: ClusterResource;
  onBack?: () => void;
  onConfigureCluster?: () => void;
  onAddMember?: (kind: ClusterAddition) => void;
}

export function ScaleToolbar(props: ScaleToolbarProps) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const additions = props.cluster ? availableClusterAdditions(props.cluster) : [];
  const directAddition = additions.length === 1 ? additions[0] : undefined;
  const addLabel = directAddition
    ? {
        "add-replica": t.scale.addReplica,
        "add-shard": t.scale.addShard,
        "add-replica-per-shard": t.scale.addReplicaPerShard,
      }[directAddition.id]
    : props.cluster
      ? t.scale.addToCluster
      : t.scale.addNode;
  return (
    <header
      className="scale-toolbar absolute start-4 top-4 z-30 flex items-center gap-2"
      aria-label={t.scale.topologyEditor}
      inert={props.inert}
      data-scope={props.cluster ? "cluster" : "overview"}
    >
      <div className="scale-toolbar-identity scale-floating-surface relative flex h-14 items-center gap-3 rounded-2xl border border-border/60 py-2 ps-3 pe-2">
        {props.cluster ? (
          <Button
            variant="outline"
            className="h-9 shrink-0 gap-1.5 rounded-lg px-2.5 text-xs"
            onClick={props.onBack}
            data-scope-focus
            aria-label={t.scale.backToOverview}
            title={t.scale.backToOverview}
          >
            <UiIcon name="arrow-left" className="rtl:rotate-180" />
            <span>
              <span className="scale-back-prefix">{t.scale.backTo}</span>
              {t.scale.overview}
            </span>
          </Button>
        ) : (
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground/70">
            <UiIcon name="network" className="size-4" />
          </div>
        )}
        <div className="min-w-0 flex-1 pe-2">
          {props.cluster ? (
            <>
              <h1
                className="truncate text-sm font-medium text-foreground"
                title={props.cluster.name}
                aria-current="page"
              >
                {props.cluster.name}
              </h1>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {DATABASE_ENGINES[props.cluster.kind]} ·{" "}
                {interpolate(t.scale.members, { count: String(instanceCount(props.cluster)) })}
              </p>
            </>
          ) : (
            <>
              <h1 className="text-sm font-medium text-foreground">{t.scale.scale}</h1>
              <p className="mt-0.5 whitespace-nowrap text-xs text-muted-foreground">
                {t.scale.topologyEditor}
              </p>
            </>
          )}
        </div>
        <DismissiblePopover open={moreOpen} onOpenChange={setMoreOpen}>
          <Button
            variant="ghost"
            size="icon"
            data-scope-focus={props.cluster ? undefined : true}
            aria-label={t.scale.canvasOptions}
            title={t.scale.canvasOptions}
            aria-expanded={moreOpen}
            aria-controls="scale-options"
            onClick={() => setMoreOpen(!moreOpen)}
          >
            <UiIcon name="more" />
          </Button>
          {moreOpen && (
            <div
              id="scale-options"
              className="absolute start-0 top-full z-30 mt-2 w-64 max-w-full rounded-2xl border border-border bg-popover p-2"
            >
              <p className="border-b border-border/50 px-3 pb-3 pt-2 text-xs leading-relaxed text-muted-foreground">
                {t.scale.localPreview}
              </p>
              {[
                {
                  label: t.scale.exportTopology,
                  Icon: "download" as const,
                  action: props.onExport,
                },
                {
                  label: t.scale.resetExample,
                  Icon: "rotate-left" as const,
                  action: props.onReset,
                },
              ].map(({ label, Icon, action }) => (
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  key={label}
                  onClick={() => {
                    action();
                    setMoreOpen(false);
                  }}
                >
                  <UiIcon name={Icon} />
                  {label}
                </Button>
              ))}
            </div>
          )}
        </DismissiblePopover>
      </div>
      <div
        className="scale-toolbar-actions scale-floating-surface flex h-14 items-center gap-1 rounded-2xl border border-border/60 p-2"
        role="group"
        aria-label={t.scale.editTopology}
      >
        <div className="scale-toolbar-history flex items-center" role="group" aria-label={t.scale.history}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t.scale.undo}
            aria-keyshortcuts="Control+Z Meta+Z"
            title={t.scale.undoShortcut}
            disabled={!props.canUndo}
            onClick={props.onUndo}
          >
            <UiIcon name="undo" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t.scale.redo}
            aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z"
            title={t.scale.redoShortcut}
            disabled={!props.canRedo}
            onClick={props.onRedo}
          >
            <UiIcon name="forward" />
          </Button>
        </div>
        <span className="mx-1 h-5 w-px bg-border/70" aria-hidden="true" />
        <Button
          variant="ghost"
          size="icon"
          aria-label={t.scale.autoLayout}
          title={t.scale.arrangeNodes}
          disabled={!props.hasNodes}
          onClick={props.onLayout}
        >
          <UiIcon name="grid" />
        </Button>
        {props.cluster && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={t.scale.clusterSettings}
            title={t.scale.clusterSettings}
            onClick={props.onConfigureCluster}
          >
            <UiIcon name="sliders" />
          </Button>
        )}
        <DismissiblePopover open={adding} onOpenChange={setAdding} className="ms-auto">
          <Button
            className="h-9 gap-1.5 px-2.5"
            aria-label={addLabel}
            aria-expanded={directAddition ? undefined : adding}
            aria-controls={directAddition ? undefined : "scale-resources"}
            title={
              directAddition?.disabled
                ? interpolate(t.scale.limitReached, {
                    count: String(
                      props.cluster?.kind === "postgres"
                        ? 8
                        : directAddition.id === "add-shard"
                          ? 12
                          : 2,
                    ),
                    name:
                      directAddition.id === "add-shard"
                        ? t.scale.primaryShards.toLowerCase()
                        : directAddition.id === "add-replica"
                          ? t.scale.readReplicas.toLowerCase()
                          : t.scale.replicasPerShard.toLowerCase(),
                  })
                : undefined
            }
            disabled={!props.canAdd || directAddition?.disabled}
            onClick={() =>
              directAddition ? props.onAddMember?.(directAddition.id) : setAdding(!adding)
            }
          >
            <UiIcon name="plus" />
            {props.cluster && !directAddition ? (
              <>
                {t.scale.add}
                <span className="scale-add-context">{t.scale.toCluster}</span>
                <UiIcon name="chevron-down" className="size-3.5" />
              </>
            ) : (
              addLabel
            )}
          </Button>
          {adding && (
            <div
              id="scale-resources"
              className="absolute end-0 top-full z-30 mt-2 max-h-[calc(100dvh-176px)] w-80 max-w-full overflow-y-auto rounded-2xl border border-border bg-popover p-2"
            >
              <p className="px-3 py-2 text-xs font-medium text-muted-foreground">
                {props.cluster ? t.scale.addToCluster : t.scale.addToCanvas}
              </p>
              {props.cluster ? (
                <ClusterMenu
                  cluster={props.cluster}
                  onAdd={(kind) => {
                    props.onAddMember?.(kind);
                    setAdding(false);
                  }}
                />
              ) : (
                <ResourceMenu
                  onAdd={(kind, mode) => {
                    props.onAdd(kind, mode);
                    setAdding(false);
                  }}
                />
              )}
            </div>
          )}
        </DismissiblePopover>
      </div>
    </header>
  );
}
