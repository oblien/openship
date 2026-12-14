"use client";

import { useCallback, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Icon } from "@repo/ui/icons";
import type { ProjectTopologyGraph, TopologyResource } from "@/components/topology/model";
import type { TopologyNodeAction, TopologySelection } from "@/components/topology/TopologyCanvas";
import { TopologySkeleton } from "@/components/topology/TopologySkeleton";
import { TopologyExportButton } from "./TopologyExportButton";
import { useTopologyFullscreen } from "@/components/topology/useTopologyFullscreen";
import { Button } from "@/components/ui/button";
import "@/components/scale/scale.css";
import "./topology.css";

const TopologyCanvas = dynamic(
  () => import("@/components/topology/TopologyCanvas").then((module) => module.TopologyCanvas),
  { ssr: false, loading: () => <TopologySkeleton /> },
);

export function ResourceTopologyPreview({
  build,
  describe,
  title,
  hint,
  summary,
  status,
  fitOnOpen = false,
}: {
  build: () => ProjectTopologyGraph;
  describe: (node: TopologyResource) => { label: string; hint: string; ariaLabel: string };
  title: string;
  hint: string;
  summary: string;
  status: string;
  fitOnOpen?: boolean;
}) {
  const [selection, setSelection] = useState<TopologySelection>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const { workspaceRef, toggleRef, trapFocus } = useTopologyFullscreen(fullscreen);
  const graph = useMemo(build, [build]);
  const open = useCallback((id: string) => setSelection({ kind: "node", id }), []);
  const node = graph.nodes.find((item) => item.id === selection?.id);
  const edge = graph.edges.find((item) => item.id === selection?.id);
  const name = (id: string) => graph.nodes.find((item) => item.id === id)?.name;
  const actions = useMemo(
    () =>
      Object.fromEntries(
        graph.nodes.map((item) => [
          item.id,
          {
            kind: "preview",
            ...describe(item),
            selected: item.id === node?.id,
            statusLabel: status,
          } satisfies TopologyNodeAction,
        ]),
      ),
    [graph.nodes, node?.id, describe, status],
  );
  return (
    <div
      ref={workspaceRef}
      data-fullscreen={fullscreen}
      className="topology-page flex min-w-0 flex-col"
      role={fullscreen ? "dialog" : undefined}
      aria-modal={fullscreen || undefined}
      aria-label={title}
      onKeyDown={(event) => {
        if (fullscreen && event.key === "Escape") setFullscreen(false);
        else trapFocus(event);
      }}
    >
      <div className="flex items-center justify-between gap-2 px-5 py-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">{hint}</p>
        <TopologyExportButton
          workspaceRef={workspaceRef}
          name={title}
          disabled={!graph.nodes.length}
        />
        <Button
          ref={toggleRef}
          type="button"
          variant="ghost"
          size="icon"
          aria-pressed={fullscreen}
          title={fullscreen ? "Exit full screen" : "Expand topology"}
          aria-label={fullscreen ? "Exit full screen" : "Expand topology"}
          onClick={() => setFullscreen((current) => !current)}
        >
          <Icon name={fullscreen ? "shrink" : "expand"} />
        </Button>
      </div>
      <div
        className={`topology-workspace overflow-hidden border-y border-border/50 ${fullscreen ? "min-h-0 flex-1" : graph.nodes.length > 6 ? "h-[clamp(28rem,64vh,44rem)]" : "h-[26rem]"}`}
      >
        <TopologyCanvas
          layoutKey={null}
          fitOnOpen={fitOnOpen}
          graph={graph}
          nodeActions={actions}
          onOpen={open}
          onSelect={setSelection}
          selection={selection}
          fullscreen={fullscreen}
          inert={false}
          ariaLabel={title}
        />
      </div>
      <div
        aria-live="polite"
        className="min-h-12 overflow-y-auto px-5 py-3 text-sm text-muted-foreground [overflow-wrap:anywhere] max-h-[25vh]"
      >
        {node ? (
          <>
            <strong className="font-medium text-foreground">{node.name}</strong> ·{" "}
            {node.description}
            {graph.edges
              .filter((item) => item.source === node.id || item.target === node.id)
              .map((item) => (
                <p key={item.id} className="mt-1 text-xs">
                  {name(item.source)} → {name(item.target)} · {item.label}
                </p>
              ))}
          </>
        ) : edge ? (
          <span>
            {name(edge.source)} → {name(edge.target)} · {edge.label}
          </span>
        ) : (
          summary
        )}
      </div>
    </div>
  );
}
