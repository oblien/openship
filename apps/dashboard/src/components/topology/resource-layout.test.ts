import { describe, expect, it } from "vitest";
import { awsComposeTopology, type AwsComposeResource } from "@repo/core";
import { buildProjectTopology, type ProjectTopologyGraph } from "./model";
import { arrangeResources } from "./resource-layout";

const desktop = { width: 1440, height: 800 };
const phone = { width: 390, height: 680 };

function storefront() {
  const delivery = awsComposeTopology({
    ingress: { domain: "shop.example.org", loadBalancer: "Private VPC origin" },
    fileSystem: "Shared files",
    services: (
      [
        { name: "sync", target: "schedule", schedule: "rate(5 minutes)", dependsOn: ["catalog"] },
        { name: "web", target: "fargate", path: "/", dependsOn: ["catalog", "sessions"] },
        { name: "api", target: "fargate", path: "/api", dependsOn: ["sessions", "orders"] },
        { name: "billing", target: "fargate", path: "/invoices", dependsOn: ["orders"], efs: true },
        { name: "cleanup", target: "schedule", schedule: "rate(1 day)", dependsOn: [], efs: true },
        { name: "catalog", target: "postgres", dependsOn: [] },
        { name: "sessions", target: "valkey", dependsOn: [] },
        { name: "orders", target: "postgres", dependsOn: [] },
      ] satisfies Omit<AwsComposeResource, "description">[]
    ).map((s) => ({ ...s, description: s.name })),
  });
  return buildProjectTopology({
    project: {
      id: "demo",
      name: "shop",
      framework: "docker-compose",
      projectType: "services",
      deployTarget: "aws",
    },
    delivery,
    services: [],
    containers: null,
    connections: [],
  });
}

function verify(graph: ProjectTopologyGraph, viewport = desktop) {
  const sizes = new Map(
    graph.nodes.map(({ id }, i) => [id, { width: 220 + (i % 3) * 50, height: 96 + (i % 4) * 24 }]),
  );
  const layout = arrangeResources(graph, sizes, viewport);
  const boxes = graph.nodes.map(({ id }) => ({ ...layout.positions[id], ...sizes.get(id)!, id }));
  for (const [id, path] of layout.paths) {
    if (!path.label) continue;
    const { width, height } = path.label;
    boxes.push({ id, x: path.label.x - width / 2, y: path.label.y - height / 2, width, height });
  }
  for (const [i, b] of boxes.entries()) {
    expect(Number.isFinite(b.x) && Number.isFinite(b.y)).toBe(true);
    for (const a of boxes.slice(0, i)) {
      if (
        a.x + a.width > b.x &&
        b.x + b.width > a.x &&
        a.y + a.height > b.y &&
        b.y + b.height > a.y
      )
        throw Error(a.id + " overlaps " + b.id);
    }
  }
  return layout;
}

describe("resource canvas layout", () => {
  it("omits a repeated delivery hostname list only on an unambiguous hop", () => {
    const graph = storefront();
    const route = graph.edges.find((edge) => edge.label === "/api")!;
    const source = graph.nodes.find((node) => node.id === route.source)!;
    source.description = route.label = "shop.example.org, api.example.org";
    const single = { nodes: graph.nodes, edges: [route] };
    const path = verify(single).paths.get(route.id);
    expect(path).toBeDefined();
    expect(path?.label).toBeUndefined();
    expect(verify(graph).paths.get(route.id)?.label).toBeDefined();
    route.label = "api.example.org";
    expect(verify(single).paths.get(route.id)?.label).toBeDefined();
  });

  it("keeps the scheduled jobs on opposite sides of a shared load balancer and the databases in dependency order", () => {
    const graph = storefront();
    const { positions, vertical, paths } = verify(graph);
    const order = (column: number) =>
      graph.nodes
        .filter((n) => n.layoutColumn === column)
        .sort(
          (a, b) => positions[a.id][vertical ? "x" : "y"] - positions[b.id][vertical ? "x" : "y"],
        )
        .map((n) => n.name);
    expect(order(2)).toEqual([
      "EventBridge Scheduler",
      "Application Load Balancer",
      "EventBridge Scheduler",
    ]);
    const workloads = order(3);
    const databases = order(4);
    if (workloads[0] === "cleanup") {
      workloads.reverse();
      databases.reverse();
    }
    expect(workloads).toEqual(["sync", "web", "api", "billing", "cleanup"]);
    expect(databases).toEqual(["catalog", "sessions", "orders", "Amazon EFS"]);
    expect(graph.edges.filter((e) => paths.get(e.id)?.label).map((e) => e.label)).toEqual([
      "/",
      "/api",
      "/invoices",
    ]);
    expect(paths.size).toBe(14);
  });
  it("reserves room for parallel bindings and long labels across screen sizes", () => {
    const graph = storefront();
    const binding = graph.edges.find((e) => e.kind === "binding")!;
    for (const suffix of ["READ", "WRITE", "REPLICA"])
      graph.edges.push({
        ...binding,
        id: "extra:" + suffix,
        label: "PRODUCTION_ANALYTICS_DATABASE_URL_" + suffix,
      });
    for (const size of [desktop, phone]) {
      const result = verify(graph, size);
      expect(result.paths.get("extra:READ")?.label).toBeDefined();
      expect(result.paths.get("extra:READ")?.label).not.toEqual(
        result.paths.get("extra:WRITE")?.label,
      );
      const axis = result.vertical ? "x" : "y";
      const ids = ["extra:READ", "extra:WRITE", "extra:REPLICA"].sort(
        (a, b) => result.paths.get(a)!.label![axis] - result.paths.get(b)!.label![axis],
      );
      expect(result.ports.get(binding.source)!.source.filter((id) => ids.includes(id))).toEqual(
        ids,
      );
      expect(result.ports.get(binding.target)!.target.filter((id) => ids.includes(id))).toEqual(
        ids,
      );
      expect(verify(graph, size)).toEqual(result);
    }
  });
  it("changes direction with the available space and preserves the input graph", () => {
    const sample = storefront();
    const graph = { nodes: sample.nodes.slice(0, 2), edges: sample.edges.slice(0, 1) };
    const before = structuredClone(graph);
    expect(verify(graph, desktop).vertical).toBe(false);
    expect(verify(graph, phone).vertical).toBe(true);
    expect(graph).toEqual(before);
  });
  it("keeps connections straight through the full width or height of a row of badges", () => {
    const graph = storefront();
    const route = graph.edges.find((edge) => edge.label === "/api")!;
    route.label = "international-orders.customer.store.example.com/v1/fulfillment";
    for (const viewport of [desktop, phone]) {
      const { paths, vertical } = verify(graph, viewport);
      const axis = vertical ? "y" : "x";
      const across = vertical ? "x" : "y";
      const badge = paths.get(route.id)!.label!;
      expect(badge.height).toBeGreaterThan(46);
      const half = (vertical ? badge.height : badge.width) / 2;
      for (const edge of graph.edges.filter((e) => e.source === route.source)) {
        const [start, end] = paths.get(edge.id)!.via;
        expect(start[axis]).toBeLessThan(badge[axis] - half);
        expect(end[axis]).toBeGreaterThan(badge[axis] + half);
        expect(start[across]).toEqual(end[across]);
      }
    }
  });
  it("packs independent services and handles mixed, incomplete and cyclic discoveries", () => {
    const graph = storefront();
    graph.nodes.push(
      ...Array.from({ length: 32 }, (_, i) => ({ ...graph.nodes[1], id: "worker" + i })),
    );
    const route = graph.edges[0];
    graph.edges.push(
      { ...route, id: "orphan", target: "missing" },
      { ...route, id: "back", source: route.target, target: route.source },
    );
    expect(verify(graph).positions.missing).toBeUndefined();
    const grid = verify({ ...graph, edges: [] });
    const boxes = Object.values(grid.positions);
    expect(Math.max(...boxes.map((b) => b.y))).toBeLessThan(2200);
    expect(Math.max(...boxes.map((b) => b.x))).toBeLessThan(3200);
    expect(verify({ nodes: [], edges: [] }).positions).toEqual({});
  });
});
