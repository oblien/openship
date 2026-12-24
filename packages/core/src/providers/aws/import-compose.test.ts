import { expect, it } from "vitest";
import { validReplicaChange, type ImportedEcsService } from "../../provider-import";
import { ecsComposeDraft } from "./import-compose";

function service(name: string): ImportedEcsService {
  return {
    id: name,
    name,
    desired: 1,
    running: 1,
    launch: "FARGATE",
    cpu: 256,
    memory: 512,
    dependsOn: [],
    routes: [],
    containers: [
      {
        name: "app",
        image: "registry.example.com/app:1",
        ports: ["3000/tcp"],
        variables: ["TOKEN"],
        storage: false,
        customStartup: false,
      },
    ],
  };
}

it("keeps service identities distinct after truncation and case folding, including reserved keys", () => {
  const long = "a".repeat(63);
  const result = ecsComposeDraft({
    services: ["Web", "web", "constructor", long + "1", long + "2"].map(service),
    resources: [],
  });
  expect(result.services.map((s) => s.name)).toEqual([
    "web",
    "web-2",
    "constructor-2",
    long,
    long.slice(0, 61) + "-2",
  ]);
  expect(Object.keys(result.compose.services)).toHaveLength(5);
  expect(result.compose.confirmed).toBe(false);
  expect(result.configurationIssue).toBeFalsy();
});

it("avoids guessed startup cycles, never opens a public port, and flags lossy conversions", () => {
  const web = service("web");
  const api = service("api");
  web.dependsOn = ["api"];
  api.dependsOn = ["web"];
  web.desired = 0;
  web.cpu = 42;
  const container = web.containers[0]!;
  container.ports.push("0/tcp", "53/udp", "65536/tcp", "10-20/tcp");
  container.variables.push("constructor", "bad.key");
  const result = ecsComposeDraft({ services: [web, api], resources: [] });
  expect(result.adjustments).toEqual(["web", "api"]);
  expect(result.services.every((s) => !s.exposed && !s.dependsOn.length)).toBe(true);
  expect(result.compose.services.web).toMatchObject({ replicas: 1, cpu: 256, memory: 512 });
  expect(result.services[0]?.ports).toEqual(["3000"]);
  expect(Object.keys(result.services[0]!.environment)).toEqual(["TOKEN"]);
});

it("requires a supported application image and enforces the native Compose size limit", () => {
  const db = service("db");
  db.containers[0]!.image = "postgres:16";
  const invalid = service("invalid");
  invalid.containers[0]!.image = "image with whitespace";
  const many = Array.from({ length: 31 }, (_, i) => service("app-" + i));
  const result = ecsComposeDraft({ services: [db, invalid, ...many], resources: [] });
  expect(result.issues).toEqual(["db", "invalid"]);
  expect(result.configurationIssue).toBeTruthy();
});

it("shares exact scale limits between the dashboard and the API", () => {
  for (const n of ["0", "-1", "2", "2.0", "03", "1e2", "101", undefined])
    expect(validReplicaChange(n, "2")).toBe(false);
  for (const n of ["1", "3", "99", "100"]) expect(validReplicaChange(n, "2")).toBe(true);
});
