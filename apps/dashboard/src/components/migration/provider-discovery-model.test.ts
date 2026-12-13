import { expect, it } from "vitest";
import { discoveryGraph, discoveryKey, type DiscoveryResource } from "@repo/core";
import {
  defaultMembers,
  discoveryChoice,
  discoveryTopology,
  projectMatches,
} from "./provider-discovery-model";

function resource(id: string, kind: DiscoveryResource["kind"], target?: string): DiscoveryResource {
  return {
    name: id,
    id,
    kind,
    priority: kind === "lambda" ? 9 : 0,
    status: "Available",
    addresses: [id],
    targets: target ? [{ address: target, label: "Endpoint", inferred: true }] : [],
  };
}

it("updates the preview for checked resources without inventing links to manual additions", () => {
  const site = resource("site", "amplify");
  const fn = resource("api", "lambda", "database");
  const db = resource("database", "rds");
  const members = [site, fn, db];
  const graph = discoveryGraph([{ resources: members, issues: [] }]);
  const selected = new Set(members.map(discoveryKey));
  const app = {
    primary: site,
    name: "Shop",
    id: "shop",
    members,
    by: "resource" as const,
    edges: [],
  };
  const matches = projectMatches(graph, selected);
  const preview = discoveryTopology({ ...app, edges: matches.edges }, "Inferred");
  expect(preview.nodes).toHaveLength(3);
  expect(preview.edges).toMatchObject([
    { source: preview.nodes[1].id, target: preview.nodes[2].id, label: "Endpoint · Inferred" },
  ]);
  selected.delete(discoveryKey(db));
  expect(projectMatches(graph, selected).edges).toEqual([]);
  const updated = defaultMembers(app, fn, selected);
  expect(discoveryChoice(app, fn, updated).related).toEqual([{ kind: "amplify", id: "site" }]);
});

it("never picks one of multiple apps sharing a dependency or resolves an ambiguous address by filtering", () => {
  const db = resource("db", "rds");
  const members = [db, resource("first", "lambda", "db"), resource("second", "lambda", "db")];
  const graph = discoveryGraph([{ resources: members, issues: [] }]);
  expect(projectMatches(graph, new Set([discoveryKey(db)])).soleDeployment).toBeUndefined();
  const duplicate = { ...db, region: "us-west-2" };
  const ambiguous = discoveryGraph([{ resources: [...members, duplicate], issues: [] }]);
  expect(projectMatches(ambiguous, new Set(members.map(discoveryKey))).edges).toEqual([]);
});
