import {
  Graph,
  layout,
  type EdgeLabel,
  type GraphLabel,
  type LayoutOptions,
  type NodeLabel,
} from "@dagrejs/dagre";
import type { ProjectTopologyGraph } from "./model";
import type { ConnectionPath } from "../scale/TrafficEdge";
import type { TopologyPositions } from "./layout";

type Size = { width: number; height: number };
export type Ports = { source: string[]; target: string[] };
export type ResourceLayout = {
  ports: Map<string, Ports>;
  positions: TopologyPositions;
  vertical: boolean;
  paths: Map<string, ConnectionPath>;
};

// Reserve label space in the layout itself. Long hostnames wrap inside the
// same width in the renderer. The full value remains in the inspector.
export const labelWidth = 208;
function labelSize(text: string): Size {
  const width =
    20 +
    Array.from(text).reduce(
      (sum, c) => sum + (/[^\x20-\x7e]/.test(c) ? 14 : /[MW@%]/.test(c) ? 12 : 8),
      0,
    );
  const lines = Math.min(4, Math.ceil((width - 20) / (labelWidth - 20)));
  return { width: Math.min(labelWidth, width), height: 10 + lines * 18 };
}

function edgeLabels(graph: ProjectTopologyGraph) {
  const labels = new Map<string, Size>();
  const frequency = new Map<string, number>();
  const outgoing = new Map<string, number>();
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ingress = new Set(
    graph.nodes.filter((n) => n.kind === "edge" || n.deliveryService === "alb").map((n) => n.id),
  );
  for (const { label, source } of graph.edges) {
    frequency.set(label, (frequency.get(label) ?? 0) + 1);
    outgoing.set(source, (outgoing.get(source) ?? 0) + 1);
  }
  for (const edge of graph.edges) {
    const route = edge.kind === "route" && ingress.has(edge.source);
    // Keep individual routes and bindings visible. A repeated relationship
    // caption on a busy map is available when inspecting the edge.
    if (!edge.label || (!route && edge.kind !== "binding" && edge.scope !== "delivery")) continue;
    // A single delivery hop can repeat the exact hostnames on its source card.
    // Keep every branch labelled when the same node has multiple destinations.
    if (
      edge.scope === "delivery" &&
      edge.kind === "route" &&
      outgoing.get(edge.source) === 1 &&
      byId.get(edge.source)?.description === edge.label
    )
      continue;
    if (
      !route &&
      (((frequency.get(edge.label) ?? 0) > 1 && graph.edges.length > 8) ||
        byId.get(edge.target)?.description === edge.label)
    )
      continue;
    labels.set(edge.id, labelSize(edge.label));
  }
  return labels;
}

// Dagre's initial sweep can put both branches of a shared dependency on
// one side of the graph. Try ordering ranks by distance from opposite ends
// of each component and keep it only when it removes crossings.
const minimizeCrossings: NonNullable<LayoutOptions["customOrder"]> = (g, order) => {
  order(g);
  const links = g.edges();
  if (links.length > 512) return;
  const nodes = g.nodes();
  const original = new Map(nodes.map((id) => [id, g.node(id).order!]));
  function crossings() {
    let total = 0;
    for (let i = 0; i < links.length; i++) {
      const a = links[i];
      for (let j = 0; j < i; j++) {
        const b = links[j];
        if (g.node(a.v).rank !== g.node(b.v).rank) continue;
        if (
          (g.node(a.v).order! - g.node(b.v).order!) * (g.node(a.w).order! - g.node(b.w).order!) <
          0
        )
          total++;
      }
    }
    return total;
  }
  const before = crossings();
  if (!before) return;
  function distances(start: string) {
    const steps = new Map([[start, 0]]);
    let last = start;
    for (const [id, depth] of steps) {
      last = id;
      for (const n of g.neighbors(id) ?? []) if (!steps.has(n)) steps.set(n, depth + 1);
    }
    return { steps, last };
  }
  const ranks = new Map<number, string[]>();
  const scores = new Map<string, number>();
  for (const id of nodes) {
    if (!scores.has(id)) {
      const first = distances(distances(id).last);
      const second = distances(first.last);
      const base = scores.size * 4;
      for (const [n, d] of first.steps)
        scores.set(n, base + d - second.steps.get(n)! + first.steps.size);
    }
    const rank = g.node(id).rank!;
    if (!ranks.has(rank)) ranks.set(rank, []);
    ranks.get(rank)!.push(id);
  }
  for (const layer of ranks.values()) {
    layer.sort((a, b) => scores.get(a)! - scores.get(b)! || original.get(a)! - original.get(b)!);
    layer.forEach((id, index) => (g.node(id).order = index));
  }
  if (crossings() >= before) for (const [id, index] of original) g.node(id).order = index;
};

/** Compare both directions at the actual canvas aspect ratio. Independent
 * resources get a grid next to or below the graph, never a single long rank. */
export function arrangeResources(
  graph: ProjectTopologyGraph,
  sizes: ReadonlyMap<string, Size>,
  viewport: Size,
  showLabels = true,
): ResourceLayout {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  const connected = new Set(edges.flatMap((e) => [e.source, e.target]));
  const independent = graph.nodes.filter((n) => !connected.has(n.id));
  const labels = showLabels ? edgeLabels(graph) : new Map<string, Size>();
  const size = (id: string) => sizes.get(id) ?? { width: 250, height: 120 };
  const cellWidth = Math.max(0, ...independent.map((n) => size(n.id).width));
  const cellHeight = Math.max(0, ...independent.map((n) => size(n.id).height));
  const gap = 32;
  const degree = new Map<string, number>();
  for (const { source, target } of edges) {
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  const fanSpace = Math.min(96, Math.max(0, Math.max(0, ...degree.values()) - 4) * 24);
  const available = {
    width: Math.max(1, viewport.width - 64),
    height: Math.max(1, viewport.height - 96),
  };
  const fit = (w: number, h: number) =>
    Math.min(available.width / Math.max(1, w), available.height / Math.max(1, h));
  function candidate(vertical: boolean) {
    const g = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true });
    g.setGraph({
      rankdir: vertical ? "TB" : "LR",
      ranksep: (vertical ? 60 : 68) + fanSpace,
      nodesep: gap,
      edgesep: 22,
    });
    for (const { id } of graph.nodes) {
      if (connected.has(id)) g.setNode(id, { ...size(id) });
    }
    for (const e of edges)
      g.setEdge(e.source, e.target, { ...labels.get(e.id), labelpos: "c" }, e.id);
    if (edges.length) layout(g, { customOrder: minimizeCrossings });
    const { width = 0, height = 0 } = g.graph();
    const positions: TopologyPositions = {};
    for (const id of connected) {
      const node = g.node(id);
      positions[id] = { x: node.x! - node.width / 2, y: node.y! - node.height / 2 };
    }
    // Keep all lines perpendicular while passing through a row of labels.
    // Otherwise the outer curves of a fan can sweep behind the middle badge.
    const axis = vertical ? "y" : "x";
    const clearance = new Map<number, number>();
    for (const { source, target, id } of edges) {
      const size = labels.get(id);
      if (!size) continue;
      const center = g.edge(source, target, id)[axis];
      if (center === undefined) continue;
      const half = (vertical ? size.height : size.width) / 2;
      clearance.set(center, Math.max(half + 4, clearance.get(center) ?? 0));
    }
    const paths = new Map<string, ConnectionPath>();
    for (const edge of edges) {
      const route = g.edge(edge.source, edge.target, edge.id);
      const badge = labels.get(edge.id);
      const sign = positions[edge.source][axis] <= positions[edge.target][axis] ? 1 : -1;
      const via = (route.points?.slice(1, -1) ?? []).flatMap((point) => {
        const offset = (clearance.get(point[axis]) ?? 0) * sign;
        return offset
          ? [
              { ...point, [axis]: point[axis] - offset },
              { ...point, [axis]: point[axis] + offset },
            ]
          : [point];
      });
      paths.set(edge.id, {
        via,
        direct: via.length === 1 && g.outEdges(edge.source, edge.target)?.length === 1,
        label:
          badge && route.x !== undefined && route.y !== undefined
            ? { ...badge, x: route.x, y: route.y }
            : undefined,
      });
    }
    let score = fit(width, height);
    if (independent.length) {
      let best = { score: 0, cols: 1, x: 0, y: 0 };
      for (let cols = 1; cols <= independent.length; cols++) {
        const w = cols * (cellWidth + gap) - gap;
        const h = Math.ceil(independent.length / cols) * (cellHeight + gap) - gap;
        for (const [x, y] of [
          [0, height ? height + gap : 0],
          [width ? width + gap : 0, 0],
        ]) {
          const score = fit(Math.max(width, x + w), Math.max(height, y + h));
          if (score > best.score)
            best = {
              score,
              cols,
              x: x || Math.max(0, (width - w) / 2),
              y: y || Math.max(0, (height - h) / 2),
            };
        }
      }
      score = best.score;
      independent.forEach(({ id }, i) => {
        const { width: w, height: h } = size(id);
        positions[id] = {
          x: best.x + (i % best.cols) * (cellWidth + gap) + (cellWidth - w) / 2,
          y: best.y + Math.floor(i / best.cols) * (cellHeight + gap) + (cellHeight - h) / 2,
        };
      });
    }
    return { score, positions, paths, vertical };
  }
  let best = candidate(false);
  if (
    edges.length &&
    (best.score < 1 || graph.nodes.length > 6 || viewport.width < viewport.height)
  ) {
    const down = candidate(true);
    // Prefer top-down for wide, branching maps when both orientations fit similarly.
    if (down.score > best.score * (graph.nodes.length > 6 ? 0.9 : 1)) best = down;
  }

  // Order read-only handles by the line leaving each card. Sorting by
  // neighbor alone would cross parallel routes between the same two nodes.
  const ports = new Map<string, Ports>();
  for (const node of graph.nodes)
    if (node.deliveryService) ports.set(node.id, { source: [], target: [] });
  const axis = best.vertical ? "x" : "y";
  for (const side of ["source", "target"] as const) {
    const coordinate = (e: (typeof edges)[number]) => {
      const path = best.paths.get(e.id)!;
      const neighbor = best.positions[side === "source" ? e.target : e.source];
      const bend = side === "source" ? path.via[0] : path.via.at(-1);
      return (path.direct || !bend ? neighbor : bend)[axis];
    };
    edges.sort((a, b) => coordinate(a) - coordinate(b));
    for (const e of edges) ports.get(e[side])?.[side].push(e.id);
  }
  return { ...best, ports };
}
