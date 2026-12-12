"use client";

import type { TopologyRelation } from "./model";
import { AppLogo } from "@/components/AppLogo";
import { Icon as UiIcon } from "@repo/ui/icons";
import { TopologyNodeCard } from "@repo/ui/topology-node";

import { memo, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useNodesInitialized,
  useReactFlow,
  useViewport,
  type Connection,
  type Node,
  type NodeProps,
  type FitViewOptions,
} from "@xyflow/react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { optionCardSurface } from "@/components/shared/OptionCard";
import { ResourceIcon } from "@/components/scale/ResourceIcon";
import { TrafficEdge, type ScaleFlowEdge } from "@/components/scale/TrafficEdge";
import { ServiceIcon } from "@/components/services/ServiceIcon";
import {
  deliveryPresentation,
  topologyPositions,
  DEFAULT_TOPOLOGY_NODE_LAYOUT,
  type TopologyNodeLayout,
  type ProjectTopologyGraph,
  type TopologyResource,
  type TopologyState,
} from "./model";
import { readTopologyPositions, saveTopologyPositions } from "./layout";
import "@xyflow/react/dist/style.css";
import "@/components/scale/scale.css";
import "./topology.css";

export type TopologySelection = { kind: "node" | "edge"; id: string } | null;
/** An optional selection action for unsaved resources, such as an import scan. */
export interface TopologyNodeAction {
  /** Preview nodes open details on selection without a separate action row. */
  kind?: "select" | "open" | "preview";
  label: string;
  ariaLabel: string;
  selected: boolean;
  disabled?: boolean;
  hint?: string;
  statusLabel?: string;
  readOnly?: boolean;
  /** Unsaved editors may expose dependency handles without changing runtime resources. */
  connectable?: boolean;
}
type ResourceFlowNode = Node<
  { resource: TopologyResource; onOpen: (id: string) => void; action?: TopologyNodeAction },
  "resource"
>;
export type TopologyNodeProps = NodeProps<ResourceFlowNode>;
const stateLabels: Record<TopologyState, string> = {
  running: "Running",
  starting: "Starting",
  restarting: "Restarting",
  stopped: "Stopped",
  failed: "Failed",
  unknown: "Status unavailable",
  disabled: "Disabled",
  configured: "Configured",
  restricted: "IAM restricted",
  pending: "Pending",
  succeeded: "Succeeded",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

function inspectableRelation(relation?: TopologyRelation) {
  return !relation?.readOnly || relation.scope === "delivery";
}

export function TopologyResourceIcon({
  resource,
  className = "size-5",
}: {
  resource: TopologyResource;
  className?: string;
}) {
  const logo = resource.deliveryService && deliveryPresentation[resource.deliveryService].logo;
  if (logo) {
    return <AppLogo src={`/provider-logos/${logo}.svg`} className={className} icon="globe" />;
  }
  if (resource.service || resource.kind === "service")
    return (
      <ServiceIcon
        service={resource.service ?? { name: resource.name, image: resource.image }}
        className={className}
      />
    );
  if (resource.deliveryService === "external") return <UiIcon name="database" className={className} />;
  if (resource.volume) return <UiIcon name="hard-drive" className={className} />;
  if (resource.role)
    return (
      <UiIcon
        name={resource.role.kind === "scheduler" ? "clock" : "terminal"}
        className={className}
      />
    );
  if (resource.database || (resource.clusterPod && resource.tone !== "service")) {
    return <ResourceIcon kind={resource.tone} className={className} />;
  }
  const Icon =
    resource.kind === "workflow-job"
      ? "terminal"
      : resource.kind === "edge"
        ? "globe"
        : resource.kind === "linked"
          ? "database"
          : resource.kind === "environment" || resource.kind === "traffic"
            ? "layers"
            : "window";
  return <UiIcon name={Icon} className={className} />;
}

export function TopologyStatus({ state }: { state: TopologyState }) {
  return (
    <span className="topology-status text-[11px] font-medium" data-state={state}>
      {stateLabels[state]}
    </span>
  );
}

const Resource = memo(function Resource({ data }: NodeProps<ResourceFlowNode>) {
  const { resource, onOpen, action } = data;
  if (resource.replicaGroup) {
    const voters =
      resource.database?.observation?.pods.filter((pod) => pod.role === "sentinel").length ?? 0;
    return (
      <article
        className="h-full w-full text-start"
        aria-label={`${resource.name}, database settings`}
      >
        <Handle
          className="topology-port"
          style={{ top: 24 }}
          type="target"
          position={Position.Left}
          isConnectable={false}
        />
        <div className="flex h-14 items-center gap-3 border-b border-border/60 px-3">
          <TopologyResourceIcon
            resource={resource}
            className="size-5 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0 flex-1">
            <h3
              className="truncate text-sm font-medium text-foreground"
              title={`Configure ${resource.name}`}
            >
              {resource.name}
            </h3>
            <p className="truncate text-xs text-muted-foreground" title={resource.description}>
              {resource.database?.config.engine === "postgres" ? "PostgreSQL" : "Redis"}
              {voters > 0 && ` · ${voters} failover voter${voters === 1 ? "" : "s"}`}
            </p>
          </div>
          <TopologyStatus state={resource.state} />
          <Button
            variant="ghost"
            size="icon"
            className="nodrag nopan shrink-0"
            aria-label={`View all instances of ${resource.name}`}
            title="View all instances"
            onClick={(event) => {
              event.stopPropagation();
              onOpen(resource.id);
            }}
          >
            <UiIcon name="layers" />
          </Button>
        </div>
        <Handle
          className="topology-port"
          style={{ top: 24 }}
          type="source"
          position={Position.Right}
          isConnectable={false}
        />
      </article>
    );
  }
  const isService = resource.kind === "service";
  const canInspectInstance =
    (isService && !!resource.container?.containerId && !resource.pending) ||
    !!resource.replicaStatus ||
    !!resource.database?.observation?.pods.length;
  const applicationRelease =
    resource.kind === "application" &&
    !resource.replicaStatus &&
    resource.state !== "disabled" &&
    resource.version;
  const preview = action?.kind === "preview";
  return (
    <TopologyNodeCard
      name={preview ? action.label : resource.name}
      description={preview ? action.hint ?? resource.description : resource.description}
      icon={<TopologyResourceIcon resource={resource} />}
      className={`scale-resource-tone ${preview ? "topology-preview-node w-full" : "w-[250px]"} ${action?.selected ? `border ${optionCardSurface(true)}` : ""}`}
      data-kind={resource.tone}
      data-pending={resource.pending}
      data-picked={action?.selected || undefined}
      data-unavailable={action?.disabled || undefined}
      aria-label={`${resource.name}, ${applicationRelease ? `deployed ${resource.version}` : (action?.statusLabel ?? stateLabels[resource.state])}${resource.pending ? ", pending changes" : ""}`}
    >
      <Handle
        className="topology-port"
        type="target"
        position={Position.Left}
        isConnectable={(isService && !action) || action?.connectable === true}
      />
      {(resource.ownerName || resource.pending) && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
          {resource.ownerName && (
            <p className="truncate text-[11px] text-muted-foreground">From {resource.ownerName}</p>
          )}
          {resource.pending && (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-warning">
              <UiIcon name="edit" className="size-2.5" />
              Pending changes
            </span>
          )}
        </div>
      )}
      {preview ? null : action?.readOnly ? (
        <div className="px-4 pb-3 text-xs topology-status" data-state={resource.state}>
          {action.statusLabel}
        </div>
      ) : (
        <div className="px-3 pb-3">
          <button
            type="button"
            className="topology-node-action nodrag nopan flex h-8 w-full items-center justify-between gap-2 rounded-lg bg-muted/50 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            role={action && action.kind !== "open" ? "checkbox" : undefined}
            aria-checked={action && action.kind !== "open" ? action.selected : undefined}
            disabled={action?.disabled}
            title={action?.hint}
            onClick={(event) => {
              event.stopPropagation();
              onOpen(resource.id);
            }}
            aria-label={
              action
                ? action.ariaLabel
                : canInspectInstance
                  ? `View instances of ${resource.name}`
                  : resource.role
                    ? `Inspect role ${resource.name}`
                    : resource.clusterPod || resource.deliveryService
                      ? `Inspect ${resource.name}`
                      : `Configure ${resource.name}`
            }
          >
            <span className="flex min-w-0 items-center gap-2 truncate">
              {action && action.kind !== "open" && (
                <Checkbox asButton={false} checked={action.selected} />
              )}
              {action
                ? action.label
                : canInspectInstance
                  ? "Instances"
                  : resource.role
                    ? "Role details"
                    : resource.clusterPod
                      ? "Inspect instance"
                      : resource.kind === "traffic"
                        ? "View traffic"
                        : resource.kind === "linked"
                          ? "View connection"
                          : resource.deliveryService ? "View details" : "Configuration"}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {applicationRelease ? (
                <span className="text-[11px] text-muted-foreground">
                  Deployed {resource.version}
                </span>
              ) : action?.statusLabel ? (
                <span className="topology-status text-xs" data-state={resource.state}>
                  {action.statusLabel}
                </span>
              ) : (
                <TopologyStatus state={resource.state} />
              )}
              {(!action || action.kind === "open") && (
                <UiIcon name="chevron-right" className="size-3 rtl:rotate-180" />
              )}
            </span>
          </button>
        </div>
      )}
      <Handle
        className="topology-port"
        type="source"
        position={Position.Right}
        isConnectable={(isService && !action) || action?.connectable === true}
      />
    </TopologyNodeCard>
  );
});

const nodeTypes = { resource: Resource };
const edgeTypes = { traffic: TrafficEdge };
const fitViewOptions = { padding: 0.2, maxZoom: 1 };
const selectionFitViewOptions: FitViewOptions = {
  padding: { top: "24px", bottom: "72px", left: "32px", right: "32px" },
  maxZoom: 1,
};
const ariaLabelConfig = {
  "node.a11yDescription.default": "Press Enter or Space to open details.",
  "edge.a11yDescription.default": "Press Enter or Space to open details.",
};
const defaultEdgeOptions = {
  type: "traffic",
  markerEnd: { type: MarkerType.ArrowClosed, color: "var(--th-on-30)", width: 15, height: 15 },
};

function CanvasTools({
  onArrange,
  fitOptions,
  arrangeLabel,
}: {
  onArrange: () => void;
  fitOptions: FitViewOptions;
  arrangeLabel: string;
}) {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const { zoom } = useViewport();
  return (
    <Panel
      position="bottom-left"
      className="topology-canvas-controls flex items-center gap-0.5 rounded-xl p-1"
    >
      <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => void zoomOut()}>
        <UiIcon name="minus" />
      </Button>
      <span className="w-10 text-center text-xs tabular-nums text-muted-foreground">
        {Math.round(zoom * 100)}%
      </span>
      <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => void zoomIn()}>
        <UiIcon name="plus" />
      </Button>
      <span className="mx-1 h-5 w-px bg-border/60" />
      <Button
        variant="ghost"
        size="icon"
        title="Fit topology to view"
        aria-label="Fit topology to view"
        onClick={() => void fitView({ ...fitOptions, duration: 200 })}
      >
        <UiIcon name="scan" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        title={arrangeLabel}
        aria-label={arrangeLabel}
        onClick={onArrange}
      >
        <UiIcon name="topology" />
      </Button>
    </Panel>
  );
}

function FitOnChange({
  revision,
  fullscreen,
  fitOptions,
}: {
  revision: number;
  fullscreen: boolean;
  fitOptions: FitViewOptions;
}) {
  const initialized = useNodesInitialized();
  const { fitView } = useReactFlow();
  // React Flow fits the initial measurements before revealing the nodes.
  // A separate initial fit would first paint them in the default viewport.
  const fitted = useRef(`${revision}:${fullscreen}`);
  useEffect(() => {
    const view = `${revision}:${fullscreen}`;
    if (!initialized || fitted.current === view) return;
    const frame = requestAnimationFrame(() => {
      fitted.current = view;
      void fitView({ ...fitOptions, duration: revision === 0 ? 0 : 200 });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, revision, fullscreen, fitView, fitOptions]);
  return null;
}

interface TopologyCanvasProps {
  /** null keeps an unsaved discovery graph in memory only. */
  layoutKey: string | null;
  graph: ProjectTopologyGraph;
  selection: TopologySelection;
  fullscreen: boolean;
  inert: boolean;
  onSelect: (selection: TopologySelection) => void;
  onOpen: (id: string) => void;
  onConnect?: (connection: Connection) => void;
  nodeActions?: Readonly<Record<string, TopologyNodeAction>>;
  /** Render workflow jobs or other resources without duplicating canvas behavior. */
  nodeComponent?: ComponentType<TopologyNodeProps>;
  nodeLayout?: TopologyNodeLayout;
  ariaLabel?: string;
  nodeDescription?: string;
  arrangeLabel?: string;
  /** Crowded embedded graphs can show connection labels only on selection. */
  showEdgeLabels?: boolean;
}

function Canvas({
  layoutKey,
  graph,
  selection,
  fullscreen,
  inert,
  onSelect,
  onOpen,
  onConnect,
  nodeActions,
  nodeComponent,
  nodeLayout = DEFAULT_TOPOLOGY_NODE_LAYOUT,
  ariaLabel = "Project topology",
  nodeDescription,
  arrangeLabel = "Arrange services",
  showEdgeLabels = true,
}: TopologyCanvasProps) {
  const fitOptions = nodeActions ? selectionFitViewOptions : fitViewOptions;
  const positions = useMemo(() => topologyPositions(graph, nodeLayout), [graph, nodeLayout]);
  const renderedNodeTypes = useMemo(
    () => (nodeComponent ? { resource: nodeComponent } : nodeTypes),
    [nodeComponent],
  );
  const storedPositions = useRef<ReturnType<typeof readTopologyPositions> | null>(null);
  if (storedPositions.current === null)
    storedPositions.current = layoutKey ? readTopologyPositions(layoutKey) : {};
  const [nodes, setNodes] = useState<ResourceFlowNode[]>([]);
  const [fitRevision, setFitRevision] = useState(0);
  const previousIds = useRef<string>("");
  useEffect(() => {
    setNodes((current) => {
      const byId = new Map(current.map((node) => [node.id, node]));
      const rearranged = graph.nodes.some((resource) => {
        const previous = byId.get(resource.id)?.data.resource;
        return (
          previous &&
          (previous.layoutHeight !== resource.layoutHeight ||
            previous.layoutWidth !== resource.layoutWidth ||
            previous.layoutPosition?.x !== resource.layoutPosition?.x ||
            previous.layoutPosition?.y !== resource.layoutPosition?.y)
        );
      });
      const occupied = (rearranged ? [] : current)
        .filter((node) => !node.parentId && graph.nodes.some((resource) => resource.id === node.id))
        .map((node) => ({
          ...node.position,
          width: node.data.resource.layoutWidth ?? nodeLayout.width,
          height: node.data.resource.layoutHeight ?? nodeLayout.height,
        }));
      return graph.nodes.map((resource) => {
        const existing = byId.get(resource.id);
        const height = resource.layoutHeight ?? nodeLayout.height;
        const width = resource.layoutWidth ?? nodeLayout.width;
        let position =
          resource.parentId || rearranged
            ? positions[resource.id]
            : (existing?.position ?? storedPositions.current?.[resource.id]);
        if (!position) {
          position = { ...positions[resource.id] };
          // New nodes must not cover a service whose position was preserved
          // from an earlier refresh or the user's own arrangement.
          while (
            occupied.some(
              (other) =>
                position!.x < other.x + other.width + 20 &&
                other.x < position!.x + width + 20 &&
                position!.y < other.y + other.height + 20 &&
                other.y < position!.y + height + 20,
            )
          )
            position.y += height + nodeLayout.gapY;
          occupied.push({ ...position, width, height });
        }
        return {
          // Keep measured dimensions so selection and refresh do not hide existing nodes.
          ...existing,
          id: resource.id,
          type: "resource" as const,
          className: resource.replicaGroup ? "topology-replica-group" : undefined,
          position,
          parentId: resource.parentId,
          extent: resource.parentId ? ("parent" as const) : undefined,
          draggable: resource.parentId ? false : undefined,
          width: resource.layoutWidth,
          height: resource.layoutHeight,
          style: { width: resource.layoutWidth, height: resource.layoutHeight },
          ...(existing?.measured &&
          (existing.data.resource.layoutHeight !== resource.layoutHeight ||
            existing.data.resource.layoutWidth !== resource.layoutWidth)
            ? { measured: { ...existing.measured, width, height } }
            : {}),
          data: { resource, onOpen, action: nodeActions?.[resource.id] },
        };
      });
    });
    const ids = graph.nodes
      .map(
        (node) =>
          `${node.id}:${node.layoutWidth ?? nodeLayout.width}:${node.layoutHeight ?? nodeLayout.height}:${node.layoutPosition?.x ?? ""}:${node.layoutPosition?.y ?? ""}`,
      )
      .sort()
      .join("|");
    if (previousIds.current && previousIds.current !== ids)
      setFitRevision((revision) => revision + 1);
    previousIds.current = ids;
  }, [graph, positions, onOpen, nodeActions, nodeLayout]);
  const edges = useMemo<ScaleFlowEdge[]>(
    () =>
      graph.edges.map((relation) => ({
        id: relation.id,
        source: relation.source,
        target: relation.target,
        sourceHandle: relation.sourceHandle,
        targetHandle: relation.targetHandle,
        focusable: inspectableRelation(relation),
        type: "traffic",
        className: selection?.kind === "node" && nodeActions?.[selection.id]?.kind === "preview"
          && (relation.source === selection.id || relation.target === selection.id)
          ? "topology-related" : undefined,
        selected: selection?.kind === "edge" && selection.id === relation.id,
        data: {
          label: relation.label,
          showLabel: showEdgeLabels && (relation.kind === "binding" || relation.scope === "delivery"),
          enabled: !relation.pending && relation.enabled !== false,
          targetGutter: relation.targetGutter,
        },
        ariaLabel: `${relation.kind}: ${relation.label || relation.description}`,
      })),
    [graph.edges, selection, nodeActions, showEdgeLabels],
  );

  return (
    <div
      className="scale-canvas h-full w-full"
      inert={inert}
      onKeyDown={(event) => {
        if (inert || event.defaultPrevented || (event.key !== "Enter" && event.key !== " ")) return;
        const target = event.target;
        if (!(target instanceof Element) || !target.matches(".react-flow__node, .react-flow__edge"))
          return;
        const id = target.getAttribute("data-id");
        if (!id || nodeActions?.[id]?.disabled || nodeActions?.[id]?.readOnly) return;
        if (
          target.classList.contains("react-flow__edge") &&
          !inspectableRelation(graph.edges.find((edge) => edge.id === id))
        )
          return;
        event.preventDefault();
        onSelect({ kind: target.classList.contains("react-flow__node") ? "node" : "edge", id });
      }}
    >
      <ReactFlow<ResourceFlowNode, ScaleFlowEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={renderedNodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={defaultEdgeOptions}
        onNodesChange={(changes) => setNodes((current) => applyNodeChanges(changes, current))}
        onNodeDragStop={(_, node, dragged) => {
          const next = { ...storedPositions.current };
          for (const item of dragged.length ? dragged : [node]) next[item.id] = item.position;
          storedPositions.current = next;
          if (layoutKey) saveTopologyPositions(layoutKey, next);
        }}
        onNodeClick={(event, node) => {
          (event.currentTarget as HTMLElement).focus({ preventScroll: true });
          if (nodeActions?.[node.id]?.disabled || nodeActions?.[node.id]?.readOnly) return;
          onSelect({ kind: "node", id: node.id });
        }}
        onEdgeClick={(event, edge) => {
          if (!inspectableRelation(graph.edges.find((relation) => relation.id === edge.id))) return;
          (event.currentTarget as SVGElement).focus({ preventScroll: true });
          onSelect({ kind: "edge", id: edge.id });
        }}
        onPaneClick={() => onSelect(null)}
        onConnect={onConnect}
        deleteKeyCode={null}
        fitView
        fitViewOptions={fitOptions}
        minZoom={0.25}
        maxZoom={1.6}
        nodesDraggable={!inert}
        nodesConnectable={!inert && !!onConnect}
        elementsSelectable={false}
        selectNodesOnDrag={false}
        panOnDrag={!inert}
        zoomOnDoubleClick={false}
        proOptions={{ hideAttribution: true }}
        aria-label={ariaLabel}
        ariaLabelConfig={
          nodeDescription
            ? { ...ariaLabelConfig, "node.a11yDescription.default": nodeDescription }
            : ariaLabelConfig
        }
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--th-on-10)" />
        <FitOnChange revision={fitRevision} fullscreen={fullscreen} fitOptions={fitOptions} />
        <CanvasTools
          fitOptions={fitOptions}
          arrangeLabel={arrangeLabel}
          onArrange={() => {
            storedPositions.current = positions;
            if (layoutKey) saveTopologyPositions(layoutKey, positions);
            setNodes((current) =>
              current.map((node) => ({ ...node, position: positions[node.id] })),
            );
            setFitRevision((revision) => revision + 1);
          }}
        />
      </ReactFlow>
    </div>
  );
}

export function TopologyCanvas(props: TopologyCanvasProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}
