"use client";

import type { TopologyRelation } from "./model";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { AppLogo } from "@/components/AppLogo";
import { Icon as UiIcon } from "@repo/ui/icons";
import { TopologyNodeCard } from "@repo/ui/topology-node";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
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
  getViewportForBounds,
  useNodeConnections,
  useNodesInitialized,
  useReactFlow,
  useViewport,
  useStore,
  useUpdateNodeInternals,
  type Connection,
  type Node,
  type NodeProps,
  type FitViewOptions,
  type Rect,
  type XYPosition,
} from "@xyflow/react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { optionCardSurface } from "@/components/shared/OptionCard";
import { ResourceIcon } from "@/components/scale/ResourceIcon";
import { TrafficEdge, type ScaleFlowEdge } from "@/components/scale/TrafficEdge";
import { ServiceIcon, serviceRole } from "@/components/services/ServiceIcon";
import { ServiceStatusIndicator } from "@/components/services/ServiceStatusBadge";
import {
  deliveryPresentation,
  topologyPositions,
  DEFAULT_TOPOLOGY_NODE_LAYOUT,
  type TopologyNodeLayout,
  type ProjectTopologyGraph,
  type TopologyResource,
  type TopologyState,
} from "./model";
import { arrangeResources, labelWidth, type Ports } from "./resource-layout";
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
  {
    resource: TopologyResource;
    onOpen: (id: string) => void;
    action?: TopologyNodeAction;
    vertical: boolean;
    adaptive: boolean;
    ports?: Ports;
  },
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

function nodeRole(resource: TopologyResource) {
  if (resource.deliveryService || resource.tone !== "service") return;
  if (resource.volume) return "storage";
  if (resource.role?.kind) return resource.role.kind;
  if (resource.service || resource.kind === "service" || resource.kind === "role") {
    const { name, image } = resource.service ?? resource;
    return serviceRole(name, image)?.role;
  }
}

export function TopologyResourceIcon({
  resource,
  className = "size-5",
}: {
  resource: TopologyResource;
  className?: string;
}) {
  const logo = resource.deliveryService && deliveryPresentation[resource.deliveryService].logo;
  if (logo === "aws") return <InfrastructureProviderLogo providerId="aws" className={className} />;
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
  if (resource.deliveryService === "external")
    return <UiIcon name="database" className={className} />;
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

export function TopologyStatus({ state, label }: { state: TopologyState; label?: string }) {
  return (
    <span className="topology-status text-[11px] font-medium" data-state={state}>
      {state === "running" && <ServiceStatusIndicator status={state} />}
      {label ?? stateLabels[state]}
    </span>
  );
}

// Managed resources are read-only. Spread their connections along the card.
// Editable services keep a single drop target for new dependency connections.
function ResourcePorts({
  data,
  type,
}: {
  data: ResourceFlowNode["data"];
  type: "source" | "target";
}) {
  const { resource, vertical, ports, action } = data;
  const side =
    type === "target"
      ? vertical
        ? Position.Top
        : Position.Left
      : vertical
        ? Position.Bottom
        : Position.Right;
  const handles = ports?.[type];
  const connected = useNodeConnections({ handleType: type }).length > 0;
  if (!handles)
    return (
      <Handle
        className="topology-port"
        data-connected={connected}
        type={type}
        position={side}
        isConnectable={(resource.kind === "service" && !action) || action?.connectable === true}
      />
    );
  const spacing = Math.min(16, 80 / Math.max(1, handles.length));
  return handles.map((id, i) => {
    const offset = 50 + (i - (handles.length - 1) / 2) * spacing;
    return (
      <Handle
        key={id}
        id={id}
        type={type}
        position={side}
        className="topology-port"
        style={{
          [vertical ? "left" : "top"]: offset + "%",
          [vertical ? "maxWidth" : "maxHeight"]: spacing * 0.8 + "%",
        }}
        isConnectable={false}
      />
    );
  });
}

const Resource = memo(function Resource({ data }: NodeProps<ResourceFlowNode>) {
  const { resource, onOpen, action } = data;
  const update = useUpdateNodeInternals();
  useLayoutEffect(() => {
    update(resource.id);
  }, [resource.id, update, data.vertical, data.ports]);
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
  const canInspectInstance =
    (resource.kind === "service" && !!resource.container?.containerId && !resource.pending) ||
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
      description={preview ? (action.hint ?? resource.description) : resource.description}
      icon={
        <TopologyResourceIcon
          resource={resource}
          className={
            data.adaptive || resource.deliveryService ? "size-full rounded-[inherit]" : "size-6"
          }
        />
      }
      className={`scale-resource-tone ${preview ? "topology-preview-node" : ""} ${data.adaptive ? "topology-adaptive" : "w-[250px]"} ${action?.selected ? `border ${optionCardSurface(true)}` : ""}`}
      data-kind={resource.tone}
      data-role={nodeRole(resource)}
      data-service={resource.deliveryService}
      data-pending={resource.pending}
      data-picked={action?.selected || undefined}
      data-unavailable={action?.disabled || undefined}
      aria-label={`${resource.name}, ${applicationRelease ? `deployed ${resource.version}` : (action?.statusLabel ?? stateLabels[resource.state])}${resource.pending ? ", pending changes" : ""}`}
    >
      <ResourcePorts type="target" data={data} />
      {(resource.ownerName || resource.pending) && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
          {resource.ownerName && (
            <p className="break-words text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              From {resource.ownerName}
            </p>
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
        <div className="px-4 pb-3 text-xs">
          <TopologyStatus state={resource.state} label={action.statusLabel} />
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
            <span className="flex min-w-0 items-center gap-2">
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
                          : resource.deliveryService
                            ? "View details"
                            : "Configuration"}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {applicationRelease ? (
                <span className="text-[11px] text-muted-foreground">
                  Deployed {resource.version}
                </span>
              ) : (
                <TopologyStatus state={resource.state} label={action?.statusLabel} />
              )}
              {(!action || action.kind === "open") && (
                <UiIcon name="chevron-right" className="size-3 rtl:rotate-180" />
              )}
            </span>
          </button>
        </div>
      )}
      <ResourcePorts type="source" data={data} />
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
const directionMarker = {
  type: MarkerType.ArrowClosed,
  color: "context-stroke",
  markerUnits: "userSpaceOnUse",
  width: 20,
  height: 20,
};

function CanvasTools({
  onArrange,
  onFit,
  arrangeLabel,
}: {
  onArrange: () => void;
  onFit: () => void;
  arrangeLabel: string;
}) {
  const { zoomIn, zoomOut } = useReactFlow();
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
        onClick={onFit}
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

// A full overview can make a large stack illegible. Focus on the ingress
// when we have one, keeping the graph inside the padded canvas where possible.
function readableViewport(bounds: Rect, width: number, height: number, entry?: XYPosition) {
  const zoom = 0.8;
  function offset(available: number, start: number, length: number, focus?: number) {
    const first = 24 - start * zoom;
    const last = available - 24 - (start + length) * zoom;
    if (last >= first) return (first + last) / 2;
    return Math.max(
      last,
      Math.min(first, focus === undefined ? first : available / 2 - focus * zoom),
    );
  }
  return {
    zoom,
    x: offset(width, bounds.x, bounds.width, entry?.x),
    y: offset(height - 48, bounds.y, bounds.height, entry?.y),
  };
}

// Parallel routes can extend past the outermost cards. React Flow's built-in
// fit includes only nodes, so include the reserved connection labels as well.
function diagramBounds(nodes: Rect, edges: ScaleFlowEdge[]): Rect {
  let { x, y } = nodes;
  let right = x + nodes.width,
    bottom = y + nodes.height;
  for (const edge of edges) {
    const label = edge.data?.path?.label;
    if (!label) continue;
    x = Math.min(x, label.x - label.width / 2);
    y = Math.min(y, label.y - label.height / 2);
    right = Math.max(right, label.x + label.width / 2);
    bottom = Math.max(bottom, label.y + label.height / 2);
  }
  return { x, y, width: right - x, height: bottom - y };
}

function CanvasViewport({
  adaptive,
  revision,
  fullscreen,
  fitOptions,
  fitOnOpen,
  ...tools
}: {
  adaptive: boolean;
  revision: number;
  fullscreen: boolean;
  fitOptions: FitViewOptions;
  fitOnOpen: boolean;
  arrangeLabel: string;
  onArrange: () => void;
}) {
  const initialized = useNodesInitialized();
  const { fitView, getNodes, getEdges, getNodesBounds, setViewport } = useReactFlow<
    ResourceFlowNode,
    ScaleFlowEdge
  >();
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const fit = useCallback(
    (overview: boolean) => {
      if (!adaptive) {
        void fitView({ ...fitOptions, duration: overview || revision ? 200 : 0 });
        return;
      }
      const nodes = getNodes();
      if (!nodes.length || !width || !height) return;
      const bounds = diagramBounds(getNodesBounds(nodes), getEdges());
      const view = getViewportForBounds(bounds, width, height, 0.05, 1, fitOptions.padding ?? 0);
      if (overview || fitOnOpen || view.zoom >= 0.65) {
        void setViewport(view, { duration: overview ? 200 : 0 });
        return;
      }
      const ingress = nodes.find(
        ({ data: { resource } }) =>
          resource.kind === "edge" || resource.deliveryService === "cloudfront",
      );
      const entry = ingress
        ? {
            x: ingress.position.x + (ingress.measured?.width ?? 0) / 2,
            y: ingress.position.y + (ingress.measured?.height ?? 0) / 2,
          }
        : undefined;
      void setViewport(readableViewport(bounds, width, height, entry));
    },
    [
      adaptive,
      fitOnOpen,
      fitOptions,
      revision,
      fitView,
      getNodes,
      getEdges,
      getNodesBounds,
      setViewport,
      width,
      height,
    ],
  );
  // Fit after measurement, without resetting pan/zoom on a status refresh.
  const fitted = useRef(adaptive ? "" : `${revision}:${fullscreen}`);
  useEffect(() => {
    const view = `${revision}:${fullscreen}`;
    if (!initialized || !width || !height || fitted.current === view) return;
    const frame = requestAnimationFrame(() => {
      fitted.current = view;
      fit(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, revision, fullscreen, width, height, fit]);
  return <CanvasTools {...tools} onFit={() => fit(true)} />;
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
  /** Show all resources initially when inspecting a proposed group. */
  fitOnOpen?: boolean;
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
  fitOnOpen = false,
}: TopologyCanvasProps) {
  const canvasWidth = useStore((state) => state.width);
  const canvasHeight = useStore((state) => state.height);
  const [sizes, setSizes] = useState(new Map<string, { width: number; height: number }>());
  // Workflow steps and expanded database replicas have explicit, parent-relative coordinates.
  const adaptive =
    !nodeComponent && !graph.nodes.some((n) => n.parentId || n.layoutPosition || n.replicaGroup);
  const fitOptions = adaptive || nodeActions ? selectionFitViewOptions : fitViewOptions;
  const arrangement = useMemo(
    () =>
      adaptive && canvasWidth && canvasHeight
        ? arrangeResources(
            graph,
            sizes,
            { width: canvasWidth, height: canvasHeight },
            showEdgeLabels,
          )
        : null,
    [graph, canvasWidth, canvasHeight, adaptive, sizes, showEdgeLabels],
  );
  const positions = useMemo(
    () => arrangement?.positions ?? topologyPositions(graph, nodeLayout),
    [arrangement, graph, nodeLayout],
  );
  const vertical = arrangement?.vertical ?? false;
  const resources = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const ports = arrangement?.ports;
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
  useLayoutEffect(() => {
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
      const occupied = (rearranged || adaptive ? [] : current)
        .filter((node) => !node.parentId && graph.nodes.some((resource) => resource.id === node.id))
        .map((node) => ({
          ...node.position,
          width: node.data.resource.layoutWidth ?? nodeLayout.width,
          height: node.data.resource.layoutHeight ?? nodeLayout.height,
        }));
      if (adaptive) {
        for (const resource of graph.nodes) {
          const saved = storedPositions.current?.[resource.id];
          if (saved)
            occupied.push({
              ...saved,
              ...(sizes.get(resource.id) ?? { width: nodeLayout.width, height: nodeLayout.height }),
            });
        }
      }
      return graph.nodes.map((resource) => {
        const existing = byId.get(resource.id);
        const height = resource.layoutHeight ?? sizes.get(resource.id)?.height ?? nodeLayout.height;
        const width = resource.layoutWidth ?? sizes.get(resource.id)?.width ?? nodeLayout.width;
        let position =
          resource.parentId || rearranged
            ? positions[resource.id]
            : adaptive && !existing?.dragging
              ? storedPositions.current?.[resource.id]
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
          data: {
            resource,
            onOpen,
            action: nodeActions?.[resource.id],
            adaptive,
            vertical,
            ports: ports?.get(resource.id),
          },
        };
      });
    });
    const ids =
      (adaptive ? `${canvasWidth}:${canvasHeight}:` : "") +
      graph.nodes
        .map(
          (node) =>
            `${node.id}:${node.layoutWidth ?? sizes.get(node.id)?.width ?? nodeLayout.width}:${node.layoutHeight ?? sizes.get(node.id)?.height ?? nodeLayout.height}:${positions[node.id].x}:${positions[node.id].y}`,
        )
        .sort()
        .join("|");
    if (previousIds.current && previousIds.current !== ids)
      setFitRevision((revision) => revision + 1);
    previousIds.current = ids;
  }, [
    graph,
    positions,
    onOpen,
    nodeActions,
    nodeLayout,
    adaptive,
    vertical,
    ports,
    sizes,
    canvasWidth,
    canvasHeight,
  ]);
  const moved = useMemo(
    () =>
      new Set(
        nodes
          .filter((n) => n.position.x !== positions[n.id]?.x || n.position.y !== positions[n.id]?.y)
          .map((n) => n.id),
      ),
    [nodes, positions],
  );
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  const [focusedNode, setFocusedNode] = useState<string | null>(null);
  const highlightedNode =
    selection?.kind === "edge" ? null : (selection?.id ?? focusedNode ?? hoveredNode);
  const edges = useMemo<ScaleFlowEdge[]>(
    () =>
      graph.edges.map((relation) => {
        const path = arrangement?.paths.get(relation.id);
        const related = relation.source === highlightedNode || relation.target === highlightedNode;
        const source = resources.get(relation.source)?.deliveryService;
        const tone = source === "ecs" ? resources.get(relation.target)?.deliveryService : source;
        return {
          id: relation.id,
          source: relation.source,
          target: relation.target,
          markerEnd: relation.scope === "delivery" ? undefined : directionMarker,
          sourceHandle: ports?.has(relation.source) ? relation.id : relation.sourceHandle,
          targetHandle: ports?.has(relation.target) ? relation.id : relation.targetHandle,
          focusable: inspectableRelation(relation),
          type: "traffic",
          className: [
            related ? "topology-related" : "",
            tone ? "topology-wire-" + tone : "",
            relation.kind === "route" ? "topology-route" : "",
          ].join(" "),
          selected: selection?.kind === "edge" && selection.id === relation.id,
          data: {
            label: relation.label,
            related,
            path: moved.has(relation.source) || moved.has(relation.target) ? undefined : path,
            showLabel: arrangement
              ? !!path?.label
              : showEdgeLabels && (relation.kind === "binding" || relation.scope === "delivery"),
            enabled: !relation.pending && relation.enabled !== false,
            targetGutter: relation.targetGutter,
          },
          ariaLabel: `${relation.kind}: ${relation.label || relation.description}`,
        };
      }),
    [graph.edges, selection, highlightedNode, showEdgeLabels, arrangement, moved, ports, resources],
  );

  return (
    <div
      className="scale-canvas h-full w-full"
      data-adaptive={adaptive || undefined}
      style={{ "--topology-label-width": labelWidth + "px" } as React.CSSProperties}
      inert={inert}
      onFocus={(event) => {
        if (!adaptive || !event.target.matches(":focus-visible")) return;
        const node = event.target.closest<HTMLElement>(".react-flow__node");
        setFocusedNode(node?.dataset.id ?? null);
      }}
      onBlur={() => setFocusedNode(null)}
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
        onNodeMouseEnter={adaptive ? (_, node) => setHoveredNode(node.id) : undefined}
        onNodeMouseLeave={adaptive ? () => setHoveredNode(null) : undefined}
        onNodesChange={(changes) => {
          setNodes((current) => applyNodeChanges(changes, current));
          if (!adaptive || !changes.some((c) => c.type === "dimensions")) return;
          setSizes((current) => {
            let next = current;
            for (const c of changes) {
              if (c.type !== "dimensions" || !c.dimensions) continue;
              const old = current.get(c.id);
              const { width, height } = c.dimensions;
              if (!width || !height || (old?.width === width && old.height === height)) continue;
              if (next === current) next = new Map(current);
              next.set(c.id, { width, height });
            }
            return next;
          });
        }}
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
        minZoom={adaptive ? 0.05 : 0.25}
        maxZoom={1.6}
        nodesDraggable={!inert}
        nodesConnectable={!inert && !!onConnect}
        elementsSelectable={false}
        selectNodesOnDrag={false}
        // The pan shortcut listens on window, even while the canvas is inert.
        panActivationKeyCode={inert ? null : "Space"}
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
        <CanvasViewport
          adaptive={adaptive}
          revision={fitRevision}
          fullscreen={fullscreen}
          fitOnOpen={fitOnOpen}
          fitOptions={fitOptions}
          arrangeLabel={arrangeLabel}
          onArrange={() => {
            storedPositions.current = {};
            if (layoutKey) saveTopologyPositions(layoutKey, {});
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
