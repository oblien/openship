// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { OverviewTab } from "./OverviewTab";

const h = vi.hoisted(() => ({
  domain: "",
  loadingTraffic: false,
  project: {} as Record<string, unknown>,
  services: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({
    projectData: h.project,
    buildData: {},
    id: "project-one",
    setActiveTab: vi.fn(),
    servicesData: { isLoading: false, services: h.services },
    selectedDomain: "",
    domain: h.domain,
    domainsData: { domains: [] },
  }),
}));
vi.mock("@/hooks/useProjectEndpoints", () => ({
  useProjectInfo: () => ({ isLoading: false }),
  useAnalyticsGeo: () => ({ data: null }),
  useAnalyticsData: () => ({ data: null, isLoadingSummary: h.loadingTraffic, isLoadingPeriods: h.loadingTraffic }),
}));
vi.mock("@/hooks/useLocalhostForward", () => ({
  useLocalhostForward: () => ({ canForward: false }),
}));
vi.mock("./ConnectedServicesCard", () => ({ ConnectedServicesCard: () => null }));
vi.mock("./UsedByCard", () => ({ UsedByCard: () => null }));

let root: Root;
let container: HTMLDivElement;
async function render() {
  await act(async () =>
    root.render(
      <I18nProvider>
        <OverviewTab />
      </I18nProvider>,
    ),
  );
}

function services(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `service-${i}`,
    name: `service-${i}`,
    ports: [],
    enabled: true,
  }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  // The #1670 reporter's project: a Compose import (11 services) whose record
  // has no workloadType and hasServer false, so the workload resolves to
  // static even though nothing about it is a static site.
  h.project = {
    id: "project-one",
    name: "Compose stack",
    slug: "compose-stack",
    isApp: false,
    framework: "unknown",
    productionMode: "static",
    runtimeMode: "docker",
    projectType: "services",
    serviceCount: 11,
    hasServer: false,
    deployTarget: "server",
    serverId: "server-one",
  };
  h.domain = "";
  h.loadingTraffic = false;
  h.services = services(11);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("overview mode label for Compose stacks", () => {
  it.each([["node", "Cloudflare Workers"], ["static", "Workers Static Assets"]])("identifies a Cloudflare %s release without a server port", async (kind, label) => {
    h.services = [];
    Object.assign(h.project, { deployTarget: "cloudflare", cloudflareRelease: { kind }, projectType: "app", hasServer: true });
    await render();
    expect(container.textContent).toContain(label);
    expect(container.textContent).not.toMatch(/3000|AWS|CloudFront/);
  });
  it.each([["node", "AWS Lambda"], ["static", "S3 + CloudFront"]])("identifies an AWS %s release without a server port", async (kind, label) => {
    h.services = [];
    Object.assign(h.project, { deployTarget: "aws", awsRelease: { kind }, projectType: "app", hasServer: true });
    await render();
    expect(container.textContent).toContain(label);
    expect(container.textContent).not.toContain("3000");
  });
  it("labels a Compose services project as a Compose stack with its service count, not a Static Site", async () => {
    await render();
    expect(container.textContent).toContain("Compose stack");
    expect(container.textContent).toContain("11 services");
    expect(container.textContent).not.toContain("Static Site");
  });

  it("uses the singular form for a one-service Compose stack", async () => {
    h.project.serviceCount = 1;
    h.services = services(1);
    await render();
    expect(container.textContent).toContain("Compose stack");
    expect(container.textContent).toContain("1 service");
    expect(container.textContent).not.toContain("Static Site");
  });

  it("keeps a plain static site labelled Static Site", async () => {
    h.project = {
      id: "project-one",
      name: "Static site",
      slug: "static-site",
      isApp: false,
      framework: "unknown",
      productionMode: "static",
      projectType: "app",
      serviceCount: 0,
      hasServer: false,
      workloadType: "static",
      deployTarget: "server",
      serverId: "server-one",
    };
    h.services = [];
    await render();
    expect(container.textContent).toContain("Static Site");
    expect(container.textContent).not.toContain("Compose stack");
  });
});

describe("overview traffic metrics", () => {
  it.each([true, false])("shows only available Cloud metrics (loading=%s)", async (loading) => {
    h.domain = "app.example.com";
    h.project.activeDeploymentId = "deployment-one";
    h.loadingTraffic = loading;
    h.project.deployTarget = "cloud";
    await render();
    expect(container.textContent).toContain("Server Requests");
    expect(container.textContent).not.toContain("Unique IPs");
    expect(container.textContent).not.toContain("Page requests");

    h.project.deployTarget = "server";
    await render();
    expect(container.textContent).toContain("Page requests");
    expect(container.textContent).not.toContain("Unique IPs");
  });
});

it("shows saved ECS placements and links only to published service paths", async () => {
  h.project.deployTarget = "aws";
  h.project.awsRelease = {
    kind: "compose", region: "eu-west-1", compose: { services: {
      web: { target: "fargate", path: "/", port: 8080 },
      api: { target: "fargate", path: "/api", port: 4000 },
      db: { target: "mysql" }, redis: { target: "valkey" },
      worker: { target: "fargate", efs: true },
    } },
  };
  h.project.providerUrl = "https://example.cloudfront.net";
  h.project.activeDeploymentId = "release";
  await render();
  expect(container.textContent).toContain("ECS Fargate");
  expect(container.textContent).toContain("eu-west-1");
  expect(container.textContent).toContain("Managed MySQL · Amazon RDS");
  expect(container.textContent).toContain("ElastiCache · Valkey");
  expect(container.querySelectorAll('a[href^="https://example.cloudfront.net"]')).toHaveLength(2);
  expect(container.querySelector('a[href="https://example.cloudfront.net/api"]')).toBeTruthy();
  expect(container.querySelector('a[href="/projects/project-one/topology"]')).toBeTruthy();
});
