import { expect, it } from "vitest";
import { discoveryKey, suggestApplications, type DiscoveryResource } from "./provider-discovery";
import {
  importProviders,
  providerProject,
  isProviderProjectKind,
  providerImportKinds,
  providerImportOptions,
  providerForImportKind,
  providerImportLabel,
  providerImportRegions,
  type ProviderImportKind,
} from "./provider-import";
import { migrationHref, parseMigrationSource } from "./migration-links";

it("uses a unique catalog entry for every importable kind, including the manual picker", () => {
  for (const provider of importProviders) {
    expect(parseMigrationSource(provider)).toBe(provider);
    expect(migrationHref(provider)).toContain("from=" + provider);
    for (const [key, label] of Object.entries(providerImportKinds[provider])) {
      const kind = key as ProviderImportKind;
      expect(providerForImportKind(kind)).toBe(provider);
      expect(providerImportLabel(kind)).toBe(label);
    }
  }
  expect(providerImportOptions.cloudflare.discovery).toBe(false);
  expect(providerImportRegions("worker")).toEqual([]);
  expect(providerImportRegions("cloudfront")).toEqual([]);
  expect(providerImportRegions("lambda").length).toBeGreaterThan(1);
  expect(parseMigrationSource("constructor")).toBeNull();
});

it("separates application deployments from inventory-only resources across providers", () => {
  const projects = importProviders
    .flatMap((p) => Object.keys(providerImportKinds[p]))
    .filter(isProviderProjectKind);
  expect(projects.sort()).toEqual([
    "amplify",
    "apprunner",
    "beanstalk",
    "cloudfront",
    "ecs",
    "lambda",
    "lambda-web",
    "pages",
    "s3",
    "worker",
  ]);
  expect(isProviderProjectKind("constructor")).toBe(false);
  expect(providerProject({ kind: "acm", domains: ["unused.example.org"] })).toBeUndefined();
  expect(providerProject({ kind: "s3", domains: [] })).toMatchObject({
    category: "assets",
    workloadType: "static",
    hasBuild: false,
    hasServer: false,
  });
  expect(providerProject({ kind: "lambda", domains: [] })).toMatchObject({
    category: "function",
    workloadType: "worker",
    hasServer: false,
  });
  expect(providerProject({ kind: "worker", domains: ["example.org"] })).toMatchObject({
    workloadType: "web",
    providerUrl: "https://example.org",
  });
});

it("counts only the site and its associated services, keeping infrastructure out of the workload count", () => {
  const related = (["lambda", "rds", "acm", "route53", "efs"] as const).map((kind) => ({
    id: kind,
    name: kind,
    kind,
    status: "Available",
  }));
  expect(
    providerProject({ kind: "cloudfront", domains: ["store.example.org"], related }),
  ).toMatchObject({
    category: "site",
    serviceCount: 3,
    providerUrl: "https://store.example.org",
    workloadType: "static",
  });
});

const node = (id: string, refs: string[] = [], priority = 0): DiscoveryResource => ({
  id,
  name: id,
  kind: priority ? "lambda" : "sqs",
  region: "us-east-1",
  status: "Available",
  priority,
  addresses: [id],
  targets: refs.map((address) => ({ address, label: "route" })),
});
const page = (...resources: DiscoveryResource[]) => ({ resources, issues: [] });

it("walks an ingress chain without claiming sibling projects or shared consumers", () => {
  const api = node("api", ["db"], 9),
    other = node("other", ["db"], 9);
  const ingress = node("ingress", ["api", "other"]);
  const edge = node("cdn", ["ingress"]);
  edge.targets.push({ address: "cert", supporting: true, label: "TLS" });
  const dns = node("zone", ["cdn", "unrelated"]);
  const apps = suggestApplications([
    page(api, other, ingress, node("db")),
    page(edge, dns, node("cert"), node("unrelated")),
  ]);
  const a = apps.find((g) => g.primary.id === "api")!;
  expect(a.members.map((n) => n.id).sort()).toEqual([
    "api",
    "cdn",
    "cert",
    "db",
    "ingress",
    "zone",
  ]);
  expect(a.edges).toHaveLength(5);
  expect(a.members.filter((n) => n.priority)).toEqual([api]);
});

it("chooses a real deployment even if its tagged infrastructure outranks it", () => {
  const group = { id: "store", name: "Store", by: "stack" as const };
  const site = { ...node("store", [], 1), kind: "cloudfront" as const, group };
  const host = { ...node("host", [], 6), kind: "ec2" as const, group };
  const cert = { ...node("tls", [], 9), kind: "acm" as const, group };
  expect(suggestApplications([page(cert, host, site)])[0]?.primary).toBe(site);
});

it("recommends the routed service ahead of an alphabetically earlier background worker", () => {
  const group = { id: "shop", name: "Shop", by: "stack" as const };
  const web = { ...node("web", [], 10), group };
  const worker = { ...node("background-worker", [], 10), group };
  const gateway = { ...node("api", ["web"]), kind: "apigateway" as const, priority: 1 };
  const apps = suggestApplications([page(worker, web), page(gateway)]);
  expect(apps.find((app) => app.by === "stack")?.primary.name).toBe("web");
});

it("keeps different regions, ambiguous endpoints and repeated pages independent", () => {
  const first = node("api", ["queue"], 9);
  const queue = node("queue");
  const second = { ...queue, region: "eu-west-1" };
  expect(discoveryKey(queue)).not.toBe(discoveryKey(second));
  const pages = [page(first, queue), page(second), page(first, queue)];
  const apps = suggestApplications(pages);
  expect(apps).toHaveLength(3);
  expect(apps[0]?.members).toEqual([first]);
  expect(suggestApplications(pages.reverse())).toEqual(apps);
});

it("keeps oversized tag groups reviewable, preserves each member and prefers an unlinked primary", () => {
  const group = { id: "g", name: "shop", by: "tag" as const };
  const nodes = Array.from({ length: 230 }, (_, i) => ({
    ...node("n" + i, [], i === 0 ? 10 : 2),
    group,
    projectId: i === 0 ? "existing" : undefined,
  }));
  const apps = suggestApplications([page(...nodes)]);
  expect(apps).toHaveLength(3);
  expect(apps.every((g) => g.members.length <= 100 && !g.primary.projectId)).toBe(true);
  expect(new Set(apps.flatMap((g) => g.members.map(discoveryKey))).size).toBe(230);
});
