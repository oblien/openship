import { describe, expect, it } from "vitest";
import { awsComposeDefaults, awsComposeDraftIssue } from "./aws-compose";
import { DEFAULT_CONFIG, type ComposeServiceInfo } from "./types";

function service(name: string, overrides: Partial<ComposeServiceInfo> = {}): ComposeServiceInfo {
  return {
    name,
    image: name,
    ports: [],
    dependsOn: [],
    volumes: [],
    environment: {},
    ...overrides,
  };
}

function draft(services: ComposeServiceInfo[]) {
  return {
    ...DEFAULT_CONFIG,
    projectType: "services" as const,
    serviceDeploymentMode: "services" as const,
    services,
    deployTarget: "aws" as const,
    awsRelease: {
      kind: "compose" as const,
      credentialId: "account",
      region: "us-east-1",
      compose: awsComposeDefaults(services),
    },
  };
}

describe("AWS service defaults", () => {
  it("rounds CPU and memory limits up together, including CPU increases to fit memory", () => {
    const config = draft([
      service("api", { advanced: { resources: { cpuCores: 0.6, memoryMb: 2200 } } }),
      service("worker", { advanced: { resources: { memoryMb: 8300 } } }),
      service("batch", { advanced: { resources: { cpuCores: 1.25 } } }),
    ]);
    expect(config.awsRelease.compose.services).toMatchObject({
      api: { cpu: 1024, memory: 3072 },
      worker: { cpu: 2048, memory: 9216 },
      batch: { cpu: 2048, memory: 4096 },
    });
    expect(awsComposeDraftIssue(config)).toBeUndefined();
  });

  it.each([{ cpuCores: 5 }, { memoryMb: 30721 }])(
    "requires explicit sizing above Fargate limits",
    (resources) => {
      const config = draft([service("batch", { advanced: { resources } })]);
      expect(awsComposeDraftIssue(config)).toContain("batch exceeds");
      config.awsRelease.compose.services.batch = { target: "fargate", cpu: 4096, memory: 30720 };
      expect(awsComposeDraftIssue(config)).toBeUndefined();
    },
  );

  it("uses a one-off task for a completed database command, keeping the actual database managed", () => {
    const config = draft([
      service("mysql"),
      service("init", {
        image: "mysql:8",
        commandArgv: ["mysql", "-e", "select 1"],
        dependsOn: ["mysql"],
      }),
      service("web", {
        dependsOn: ["init"],
        advanced: { dependsOnConditions: { init: "service_completed_successfully" } },
        exposed: true,
        expose: ["8888/tcp"],
      }),
      service("api", { exposed: true, ports: ["8080:3000"] }),
    ]);
    expect(config.awsRelease.compose.services).toEqual({
      mysql: { target: "mysql" },
      init: { target: "job" },
      web: { target: "fargate", path: "/", port: 8888 },
      api: { target: "fargate", path: "/api", port: 3000 },
    });
    expect(awsComposeDraftIssue(config)).toBeUndefined();
    config.awsRelease.compose.services.init = { target: "schedule", schedule: "rate(1 hour)" };
    expect(awsComposeDraftIssue(config)).toContain("startup dependencies");
  });

  it("prevents bind mounts and requires EFS for named task volumes", () => {
    const config = draft([service("worker", { volumes: ["./local:/uploads"] })]);
    expect(awsComposeDraftIssue(config)).toContain("bind mount");
    config.services[0].volumes = ["files:/uploads"];
    expect(awsComposeDraftIssue(config)).toBeUndefined();
    config.awsRelease.compose.services.worker.efs = false;
    expect(awsComposeDraftIssue(config)).toContain("Enable shared file storage (Amazon EFS)");
  });
});
