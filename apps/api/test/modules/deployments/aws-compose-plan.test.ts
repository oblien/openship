import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  projectDomainCapabilities,
  estimateAwsCompose,
  awsComposeIssue,
  awsComposeRoutes,
  changedAwsRoutes,
  type AwsComposeOptions,
} from "@repo/core";
import { parseComposeFile } from "@repo/platform/engine/lib/compose-parser";
import { planAwsCompose } from "@repo/platform/engine/modules/deployments/compose/aws/plan";
import type { DeploymentConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";

const from = (folder: string, services: AwsComposeOptions["services"]) => {
  const input = readFileSync(
    new URL(
      "../../../../../packages/adapters/test/fixtures/aws-compose/" + folder + "/compose.yaml",
      import.meta.url,
    ),
    "utf8",
  );
  const parsed = parseComposeFile(input);
  const compose = { confirmed: true, services };
  const awsRelease = {
    credentialId: "test",
    region: "us-east-1",
    kind: "compose" as const,
    compose,
  };
  return {
    awsRelease,
    composeServices: parsed.services,
    deployTarget: "aws",
  } as DeploymentConfigSnapshot;
};
it("plans the HTTP/worker fixture with a single public route and compares always-on costs", () => {
  const privateWorker = { target: "fargate" as const };
  const snapshot = from("public-worker", {
    web: { ...privateWorker, port: 80, path: "/" },
    worker: privateWorker,
  });
  const plan = planAwsCompose(snapshot);
  expect(plan.services[1]).toMatchObject({ name: "worker", dependsOn: ["web"] });
  const options = snapshot.awsRelease!.compose!;
  const publicCost = estimateAwsCompose(options, { builds: 0, requests: 0 });
  expect(projectDomainCapabilities(snapshot).customDomains).toBe(true);
  options.services.web = privateWorker;
  expect(projectDomainCapabilities(snapshot).customDomains).toBe(false);
  const privateCost = estimateAwsCompose(options, { builds: 0, requests: 0 });
  expect(publicCost.low - privateCost.low).toBeCloseTo(730 * 0.0225);
  options.services.web = { ...privateWorker, replicas: 3 };
  expect(estimateAwsCompose(options).low).toBeGreaterThan(privateCost.low);
});
it("maps WordPress storage separately from the private database", () => {
  const snapshot = from("wordpress-mysql", {
    wordpress: { target: "fargate", path: "/", port: 80, efs: true },
    mysql: { target: "mysql" },
  });
  const [mysql, wordpress] = planAwsCompose(snapshot).services;
  expect(mysql).toMatchObject({ name: "mysql", target: "mysql", volumes: [] });
  expect(wordpress!.volumes).toEqual([
    { name: "uploads", path: "/var/www/html/wp-content/uploads", readOnly: false },
  ]);
  snapshot.awsRelease!.compose!.services.wordpress!.efs = false;
  expect(() => planAwsCompose(snapshot)).toThrow("EFS");
});
it("keeps a read-only named mount read-only when Compose also declares nocopy", () => {
  const snapshot = from("public-worker", {
    web: { target: "fargate", efs: true },
    worker: { target: "fargate" },
  });
  const web = snapshot.composeServices!.find((s) => s.name === "web")!;
  web.volumes = parseComposeFile(`
services:
  web:
    image: nginx
    volumes:
      - type: volume
        source: assets
        target: /assets
        read_only: true
        volume:
          nocopy: true
      - cache:/cache:nocopy,rw
volumes:
  assets:
  cache:
`).services[0]!.volumes;
  expect(planAwsCompose(snapshot).services.find((s) => s.name === "web")!.volumes).toEqual([
    { name: "assets", path: "/assets", readOnly: true },
    { name: "cache", path: "/cache", readOnly: false },
  ]);
});

it.each(["ro,rw", "ro,ro", "ro,z", "ro,unknown", "ro,nocopy:rw"])(
  "rejects invalid or unsupported EFS mount options %s",
  (mode) => {
    const snapshot = from("public-worker", {
      web: { target: "fargate", efs: true },
      worker: { target: "fargate" },
    });
    snapshot.composeServices!.find((s) => s.name === "web")!.volumes = ["data:/data:" + mode];
    expect(() => planAwsCompose(snapshot)).toThrow(/volume/i);
  },
);

it("plans a real Compose file with ordered migration, named Dockerfile, cache and database", () => {
  const snapshot = from("node-data", {
    api: { target: "fargate", path: "/", port: 3000 },
    db: { target: "postgres" },
    migrate: { target: "job" },
    cache: { target: "valkey" },
  });
  const { services } = planAwsCompose({ ...snapshot, rootDirectory: "packages/api" });
  expect(services.map((s) => s.name)).toEqual(["db", "migrate", "cache", "api"]);
  // Declared through the API with no rootDirectory: the compose file's own folder.
  const declared = planAwsCompose({
    ...snapshot,
    rootDirectory: "",
    composePath: "packages/api/compose.yaml",
  });
  expect(declared.services[3]).toMatchObject({ build: "packages/api/api" });
  expect(services[1]!.command![0]).toEqual("psql");
  expect(services[3]).toMatchObject({ dockerfile: "Containerfile", build: "packages/api/api" });
  snapshot.awsRelease!.compose!.services.db = {
    target: "existing",
    endpoint: "private.example.test",
  };
  expect(planAwsCompose(snapshot).services[0]!.endpoint).toBe("private.example.test");
  snapshot.awsRelease!.compose!.confirmed = false;
  expect(() => planAwsCompose(snapshot)).toThrow("Review");
});
it("rejects malformed placements, host mounts, cycles, and dependency references outside the stack", () => {
  const snapshot = from("public-worker", {
    web: { target: "fargate" },
    worker: { target: "fargate" },
  });
  const web = snapshot.composeServices!.find((s) => s.name === "web")!;
  web.volumes = ["/var/run/docker.sock:/docker.sock"];
  expect(() => planAwsCompose(snapshot)).toThrow("Host paths");
  web.volumes = [];
  web.dependsOn = ["worker"];
  expect(() => planAwsCompose(snapshot)).toThrow("Circular");
  web.dependsOn = ["absent"];
  expect(() => planAwsCompose(snapshot)).toThrow("absent");
  for (const invalid of [
    { target: "fargate", cpu: 256, memory: 5120 },
    { target: "fargate", port: 80, path: "/admin" },
    { target: "schedule", schedule: "rate(0 minutes)" },
    { target: "existing", endpoint: "postgres://user:pass@db" },
  ] as const)
    expect(awsComposeIssue({ confirmed: true, services: { web: invalid } })).toBeTruthy();
});

it("keeps ECS health check and shutdown durations in seconds and blocks unsupported settings", () => {
  const snapshot = from("public-worker", {
    web: { target: "fargate" },
    worker: { target: "fargate" },
  });
  const web = snapshot.composeServices!.find((s) => s.name === "web")!;
  web.advanced = {
    healthcheck: {
      test: "curl -f localhost",
      interval: "10s",
      retries: 3,
      timeout: "5s",
      startPeriod: "1m",
    },
    stopGracePeriod: "1m30s",
  };
  expect(planAwsCompose(snapshot).services[0]).toMatchObject({
    healthCheck: ["CMD-SHELL", "curl -f localhost"],
    healthInterval: 10,
    healthRetries: 3,
    healthTimeout: 5,
    healthStartPeriod: 60,
    stopTimeout: 90,
  });
  web.advanced.healthcheck!.timeout = "500ms";
  expect(() => planAwsCompose(snapshot)).toThrow("timeout");
  web.advanced = {};
  snapshot.awsRelease!.compose!.services.web = {
    target: "existing",
    endpoint: "legacy.example.com",
  };
  expect(() => planAwsCompose(snapshot)).toThrow("application or task");
});

it("uses the regional build price and skips build charges for prebuilt images", () => {
  const options: AwsComposeOptions = { confirmed: true, services: { web: { target: "fargate" } } };
  const quote = estimateAwsCompose(options, { buildMinuteUsd: 0.012, minutes: 2, builds: 20 });
  const prebuilt = estimateAwsCompose(options, { minutes: 0, builds: 20 });
  expect(quote.low - prebuilt.low).toBeCloseTo(0.48);
  expect(quote.high - prebuilt.high).toBeCloseTo(0.48);
  expect(quote.items.filter((item) => item.name.includes("CodeBuild"))).toHaveLength(1);
  expect(prebuilt.items.some((item) => item.name.includes("CodeBuild"))).toBe(false);
});

it("wraps normalized argv health checks and keeps interpolated values out of task definitions", () => {
  const snapshot = from("public-worker", {
    web: { target: "fargate" },
    worker: { target: "fargate" },
  });
  const web = snapshot.composeServices!.find((s) => s.name === "web")!;
  const parse = (field: string) =>
    parseComposeFile("services:\n  web:\n    image: nginx\n    " + field, {
      env: { TOKEN: "sensitive" },
    }).services[0]!.advanced;
  web.advanced = parse('healthcheck: { test: [CMD, curl, "-f", "localhost"] }');
  expect(planAwsCompose(snapshot).services[0]!.healthCheck).toEqual([
    "CMD",
    "curl",
    "-f",
    "localhost",
  ]);
  web.advanced = parse('healthcheck: { test: [CMD-SHELL, "test $$TOKEN"] }');
  expect(planAwsCompose(snapshot).services[0]!.healthCheck).toEqual(["CMD-SHELL", "test $TOKEN"]);
  for (const field of ['entrypoint: [echo, "$TOKEN"]', 'healthcheck: { test: "test $TOKEN" }']) {
    web.advanced = parse(field);
    expect(() => planAwsCompose(snapshot)).toThrow("runtime shell variables");
  }
});

it("compares routing alone across saved and live plans, including additions and removals", () => {
  const options: AwsComposeOptions = { confirmed: true, services: {
    web: { target: "fargate", path: "/", port: 80 },
    api: { target: "fargate", path: "/", port: 4000, hostnames: ["b.example.org", "a.example.org"] },
    worker: { target: "fargate" },
  } };
  const live = awsComposeRoutes(options);
  options.services.api.hostnames!.reverse();
  options.services.web.replicas = 2;
  expect(changedAwsRoutes(awsComposeRoutes(options), live).size).toBe(0);
  options.services.web.healthPath = "/health";
  options.services.api = { target: "fargate" };
  options.services.worker = { target: "fargate", path: "/jobs", port: 9000 };
  expect(changedAwsRoutes(awsComposeRoutes(options), live)).toEqual(new Set(["web", "api", "worker"]));
});

it("preserves per-service domains while requiring one shared root and unambiguous hosts", () => {
  const snapshot = from("public-worker", {
    web: {target: "fargate", path: "/", port: 80},
    worker: {target: "fargate", path: "/", port: 4000, hostnames: ["api.example.org", "api.example.net"]},
  });
  const options = snapshot.awsRelease!.compose!;
  expect(planAwsCompose(snapshot).services.find(s => s.name === "worker")?.hostnames)
    .toEqual(["api.example.org", "api.example.net"]);
  for (const hosts of [[], [""], ["*.example.org"], ["https://bad.org"], ["bad.org:4000"],
    ["api.example.org", "API.example.org"], Array.from({length: 100}, (_, i) => i + ".example.org")]) {
    options.services.worker.hostnames = hosts;
    expect(() => planAwsCompose(snapshot)).toThrow();
  }
  options.services.worker.hostnames = ["api.example.org"];
  options.services.web.path = "/app";
  expect(awsComposeIssue(options)).toContain("root path");
  options.services.web.path = "/";
  options.services.worker.path = undefined;
  expect(awsComposeIssue(options)).toContain("public route");
});
