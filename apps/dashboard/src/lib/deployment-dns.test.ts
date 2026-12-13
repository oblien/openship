import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@/context/deployment/types";
import { readFileSync } from "node:fs";

import {
  selectedHostingDomains,
  updateHostingRoutes,
  appInstallDnsTargets,
  selectedDeploymentDns,
  deploymentRoutingIssue,
  attachDeploymentDomainIds,
  deploymentDnsTargets,
} from "./deployment-dns";

const endpoint = (customDomain: string) => ({
  id: customDomain,
  port: "3000",
  targetPath: "",
  domain: "",
  customDomain,
  domainType: "custom" as const,
});

describe("deploymentDnsTargets", () => {
  const destination = { deployTarget: "server" as const, serverId: "server-1" };
  const deployed = {
    ...destination,
    activeDeploymentId: "active-deployment",
    domains: [{ id: "domain-api", hostname: "API.EXAMPLE.COM" }],
  };

  it("leaves DNS setup to the hosting provider when switching from a server to AWS", () => {
    expect(deploymentDnsTargets({
      deployTarget: "aws",
      publicEndpoints: [endpoint("previous-server.example.com")],
      services: [],
    }, deployed)).toEqual([]);
  });

  it("checks custom aliases only for the hosting destination that will publish them", () => {
    const config = { ...DEFAULT_CONFIG, hostingRoutes: [{ id: "first" }, { id: "second", hostname: "" }] };
    expect(deploymentRoutingIssue({ ...config, ...destination })).toBeUndefined();
    expect(deploymentRoutingIssue({ ...config, deployTarget: "aws", awsRelease: {
      kind: "static", credentialId: "hosting-account", region: "us-east-1",
    } })).toBe("invalid");
  });

  it("skips existing hostnames on the same deployed destination", () => {
    expect(
      deploymentDnsTargets(
        {
          ...destination,
          publicEndpoints: [endpoint("api.example.com")],
          services: [],
        },
        deployed,
      ),
    ).toEqual([]);
  });

  it("keeps only new hostnames, including a newly enabled www route", () => {
    expect(
      deploymentDnsTargets(
        {
          ...destination,
          publicEndpoints: [
            endpoint("api.example.com"),
            endpoint("www.api.example.com"),
            endpoint("new.example.com"),
          ],
          services: [],
        },
        deployed,
      ),
    ).toEqual([
      { hostname: "www.api.example.com", includeWww: false },
      { hostname: "new.example.com", includeWww: false },
    ]);
  });

  it.each([
    { ...deployed, activeDeploymentId: null },
    { ...deployed, serverId: "another-server" },
    { ...deployed, deployTarget: "local" },
    { ...deployed, deployTarget: undefined },
  ])("keeps DNS setup for a first deployment or changed/unknown destination (%j)", (project) => {
    expect(
      deploymentDnsTargets(
        {
          ...destination,
          publicEndpoints: [endpoint("api.example.com")],
          services: [],
        },
        project,
      ),
    ).toEqual([{ hostname: "api.example.com", includeWww: false }]);
  });

  it("recognizes an unchanged Cloud workspace and prompts when it changes", () => {
    const config = {
      deployTarget: "cloud" as const,
      workspaceId: "workspace-1",
      serverId: "execution-1",
      publicEndpoints: [endpoint("api.example.com")],
      services: [],
    };
    const project = {
      ...deployed,
      deployTarget: "cloud",
      workspaceId: "workspace-1",
      serverId: "execution-1",
    };
    expect(deploymentDnsTargets(config, project)).toEqual([]);
    expect(deploymentDnsTargets({ ...config, workspaceId: "workspace-2" }, project)).toHaveLength(1);
  });

  it("sends DNS selections only for the routes owned by the active deployment mode", () => {
    const config = {
      publicEndpoints: [endpoint("www.example.com"), endpoint("example.com")],
      services: [{ exposed: true, domainType: "custom", customDomain: "svc.example.com" }],
      monorepoApps: [{ enabled: true, publicEndpoints: [endpoint("app.example.com")] }],
      routingDnsConnections: {
        "example.com": "project-dns",
        "svc.example.com": "service-dns",
        "app.example.com": "app-dns",
        "removed.example.com": "stale-dns",
      },
    };
    const selected = (projectType: string, serviceDeploymentMode: string, noPublicRoute: boolean) =>
      selectedDeploymentDns({ ...config, projectType, serviceDeploymentMode, noPublicRoute } as never);
    expect(selected("monorepo", "single", false)).toEqual([
      { hostname: "example.com", credentialId: "project-dns" },
    ]);
    expect(selected("app", "single", true)).toEqual([]);
    expect(selected("monorepo", "services", true)).toEqual([{ hostname: "app.example.com", credentialId: "app-dns" }]);
    expect(selected("services", "services", true)).toEqual([{ hostname: "svc.example.com", credentialId: "service-dns" }]);
  });

  it("finds a Docker single-app custom domain", () => {
    expect(deploymentDnsTargets({ publicEndpoints: [endpoint("app.example.com")], services: [] }))
      .toEqual([{ hostname: "app.example.com", includeWww: false }]);
  });

  it("finds scalar and multi-route Docker Compose domains (#663)", () => {
    expect(deploymentDnsTargets({
      publicEndpoints: [],
      services: [
        {
          name: "web",
          ports: ["3000:3000"],
          dependsOn: [],
          environment: {},
          volumes: [],
          exposed: true,
          domainType: "custom",
          customDomain: "web.example.com",
        },
        {
          name: "admin",
          ports: ["4000:4000", "4001:4001"],
          dependsOn: [],
          environment: {},
          volumes: [],
          exposed: true,
          publicEndpoints: [endpoint("admin.example.com"), endpoint("metrics.example.com")],
        },
      ],
    } as never)).toEqual([
      { hostname: "web.example.com", includeWww: false },
      { hostname: "admin.example.com", includeWww: false },
      { hostname: "metrics.example.com", includeWww: false },
    ]);
  });

  it("ignores non-custom and unexposed Compose routes", () => {
    expect(deploymentDnsTargets({
      publicEndpoints: [],
      services: [
        {
          name: "private",
          exposed: false,
          domainType: "custom",
          customDomain: "private.example.com",
        },
        { name: "free", exposed: true, domainType: "free", domain: "free" },
      ],
    } as never)).toEqual([]);
  });

  it("groups www with its apex but preserves a standalone www hostname", () => {
    expect(deploymentDnsTargets({
      publicEndpoints: [endpoint("example.com"), endpoint("www.example.com")],
      services: [],
    })).toEqual([{ hostname: "example.com", includeWww: true }]);

    expect(deploymentDnsTargets({
      publicEndpoints: [endpoint("www.only.example.com")],
      services: [],
    })).toEqual([{ hostname: "www.only.example.com", includeWww: false }]);
  });

  it("normalizes and deduplicates hostnames across project and service routes", () => {
    expect(deploymentDnsTargets({
      publicEndpoints: [endpoint("HTTPS://App.Example.com/")],
      services: [{
        name: "web",
        exposed: true,
        domainType: "custom",
        customDomain: "app.example.com",
      }],
    } as never)).toEqual([{ hostname: "app.example.com", includeWww: false }]);
  });

  it("derives the app install gate from custom routes only", () => {
    expect(appInstallDnsTargets([
      { mode: "port" },
      { mode: "free", customDomain: "ignored.example.com" },
      { mode: "custom", customDomain: "HTTPS://App.Example.com/" },
      { mode: "custom", customDomain: "app.example.com" },
    ])).toEqual([{ hostname: "app.example.com", includeWww: false }]);
  });

  it("attaches persisted domain ids by normalized hostname without mutating targets", () => {
    const targets = [
      { hostname: "app.example.com", includeWww: false, domainId: "draft_not_a_domain" },
      { hostname: "missing.example.com", includeWww: false },
    ];

    expect(attachDeploymentDomainIds(targets, [
      { id: "dom_app", hostname: "APP.EXAMPLE.COM" },
      { id: 123, hostname: "missing.example.com" },
    ])).toEqual([
      { hostname: "app.example.com", includeWww: false, domainId: "dom_app" },
      { hostname: "missing.example.com", includeWww: false, domainId: null },
    ]);
    expect(targets).toEqual([
      { hostname: "app.example.com", includeWww: false, domainId: "draft_not_a_domain" },
      { hostname: "missing.example.com", includeWww: false },
    ]);
  });

  it("expands an apex/www preview pair so each persisted row gets Auto DNS", () => {
    expect(attachDeploymentDomainIds(
      [{ hostname: "example.com", includeWww: true }],
      [
        { id: "dom_apex", hostname: "example.com" },
        { id: "dom_www", hostname: "www.example.com" },
      ],
    )).toEqual([
      { hostname: "example.com", includeWww: false, domainId: "dom_apex" },
      { hostname: "www.example.com", includeWww: false, domainId: "dom_www" },
    ]);
  });

  it("is the source used by the Deploy-click DNS gate", () => {
    const sidebar = readFileSync(
      new URL("../app/(dashboard)/(deployment)/deploy/[slug]/components/Sidebar.tsx", import.meta.url),
      "utf8",
    );
    expect(sidebar).toContain("deploymentDnsTargets(config)");
    expect(sidebar).toContain("<DnsRecordsModal");
    expect(sidebar).toContain("targets={dnsTargets}");
  });

  it("wires the app install DNS targets into the pre-deploy modal", () => {
    const installPage = readFileSync(
      new URL("../app/(dashboard)/apps/new/[appId]/page.tsx", import.meta.url),
      "utf8",
    );
    expect(installPage).toContain("appInstallDnsTargets(routes ?? [])");
    expect(installPage).toContain("<DnsRecordsModal");
  });
});

it("keeps per-service DNS grants out of the AWS plan and detects shared alias collisions", () => {
  const initial: typeof DEFAULT_CONFIG = {
    ...DEFAULT_CONFIG, deployTarget: "aws",
    hostingRoutes: [{ id: "primary", hostname: "example.com" }],
    awsRelease: { kind: "compose", region: "us-east-1", credentialId: "aws",
      compose: { confirmed: true, services: {
        web: { target: "fargate", path: "/", port: 80 },
        api: { target: "fargate", path: "/", port: 4000, hostnames: [""] },
      } } },
  };
  const config = { ...initial, ...updateHostingRoutes(initial, [
    {id: "api1", hostname: "api.example.com", dnsCredentialId: "dns", replacement: "approval"},
    {id: "api2", hostname: "v2.example.com"},
  ], "api") };
  expect(config.awsRelease?.compose?.services.api).toEqual({
    target: "fargate", path: "/", port: 4000, hostnames: ["api.example.com", "v2.example.com"],
  });
  expect(config.awsRelease?.compose?.confirmed).toBe(false);
  expect(selectedHostingDomains(config)).toEqual([
    {hostname: "example.com"},
    {hostname: "api.example.com", dnsCredentialId: "dns", replacement: "approval"},
    {hostname: "v2.example.com"},
  ]);
  expect(deploymentRoutingIssue({ ...config, hostingRoutes: [{ id: "primary", hostname: "API.EXAMPLE.COM" }] })).toBe("duplicate");
  expect(selectedHostingDomains({ ...config, projectId: "saved", hostingRoutes: [] })).toEqual([]);
  expect(selectedHostingDomains({
    ...config, projectId: "saved", hostingRoutes: [],
    activeAwsRoutes: [{ name: "api", path: "/", port: 4000, hostnames: ["v2.example.com"] }],
  })).toEqual([{ hostname: "api.example.com", dnsCredentialId: "dns", replacement: "approval" }]);
  expect(selectedHostingDomains({ ...config, awsRelease: { ...config.awsRelease!, compose: {
    confirmed: true, services: {web: {target: "fargate"}, api: {target: "fargate"}},
  } } })).toEqual([]);
});
