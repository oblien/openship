import { describe, expect, it } from "vitest";
import type { AwsComposeOptions } from "@repo/core";
import { DEFAULT_CONFIG } from "@/context/deployment/types";
import { awsComposePreview } from "./AwsComposeTopology";

const service = { ports: [], volumes: [], dependsOn: [], environment: {} };

describe("AWS Compose topology preview", () => {
  it("projects shared ingress, host-specific routes, dependencies and storage without draft secrets", () => {
    const plan: AwsComposeOptions = {
      confirmed: false,
      services: {
        web: { target: "fargate", path: "/", port: 3000, replicas: 2, efs: true },
        api: { target: "fargate", path: "/v2", port: 8000, hostnames: ["api.example.org"] },
        db: { target: "postgres", databaseMode: "aurora" },
        cache: { target: "valkey" },
        seed: { target: "job" },
        nightly: { target: "schedule", schedule: "rate(1 day)", efs: true },
      },
    };
    const graph = awsComposePreview(
      {
        ...DEFAULT_CONFIG,
        services: [
          {
            ...service,
            name: "web",
            dependsOn: ["db", "cache", "seed"],
            environment: { TOKEN: "private-value" },
          },
          ...["api", "db", "cache", "seed", "nightly"].map((name) => ({ ...service, name })),
        ],
        hostingRoutes: [{ id: "primary", hostname: "example.org", dnsCredentialId: "private-credential" }],
      },
      plan,
      true,
    );
    expect(new Set(graph.nodes.map((node) => node.layoutColumn))).toEqual(new Set([0, 1]));
    const routes = graph.edges.map((edge) => [
      graph.nodes.find((node) => node.id === edge.source)?.name,
      graph.nodes.find((node) => node.id === edge.target)?.name,
      edge.label,
    ]);
    expect(routes).toEqual(
      expect.arrayContaining([
        ["Amazon CloudFront", "Application Load Balancer", "Private VPC origin"],
        ["Application Load Balancer", "web", "/"],
        ["Application Load Balancer", "api", "api.example.org/v2"],
        ["web", "db", "Depends on"],
        ["web", "cache", "Depends on"],
        ["web", "seed", "Depends on"],
        ["web", "Amazon EFS", "Mounted volume"],
        ["nightly", "Amazon EFS", "Mounted volume"],
        ["EventBridge Scheduler", "nightly", "Run task"],
      ]),
    );
    expect(graph.nodes.filter((node) => node.deliveryService === "efs")).toHaveLength(1);
    expect(graph.nodes.find((node) => node.deliveryService === "cloudfront")?.description).toBe(
      "example.org",
    );
    expect(graph.nodes.find((node) => node.name === "db")?.description).toContain("Aurora");
    expect(graph.edges.every((edge) => edge.readOnly)).toBe(true);
    expect(JSON.stringify(graph)).not.toMatch(/private-value|private-credential/);
  });

  it("keeps a worker and its external database private even with a draft hostname", () => {
    const graph = awsComposePreview(
      {
        ...DEFAULT_CONFIG,
        hostingHostname: "unused.example.org",
        services: [
          { ...service, name: "worker", dependsOn: ["data"] },
          { ...service, name: "data" },
        ],
      },
      {
        confirmed: true,
        services: { worker: { target: "fargate" }, data: { target: "existing", endpoint: "db.internal" } },
      },
    );
    expect(graph.nodes.map((node) => node.deliveryService)).toEqual(["ecs", "external"]);
    expect(graph.edges.map((edge) => edge.label)).toEqual(["Depends on"]);
    expect(JSON.stringify(graph)).not.toContain("unused.example.org");
  });
});
