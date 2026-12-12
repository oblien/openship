import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { ProjectSidebar } from "./ProjectSidebar";
import { AwsComposeRoutes } from "./AwsComposeRoutes";
import type { AwsComposeOptions, AwsComposeRoute } from "@repo/core";

const h = vi.hoisted(() => ({
  routing: false,
  stack: undefined as AwsComposeOptions | undefined,
  live: [] as AwsComposeRoute[],
  domains: [] as Array<{ domain: string; verified: boolean; primary: boolean; status: string }>,
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({
    id: "project",
    projectData: {
      id: "project",
      name: "App",
      framework: "vite",
      latestDeploymentStatus: "ready",
      activeDeploymentId: "live",
      awsRelease: h.stack && { kind: "compose", compose: h.stack },
      activeAwsRoutes: h.live,
      lifecycleOperation: h.routing ? { kind: "routing", status: "running" } : null,
    },
    projectNotFound: false,
    tabs: [],
    activeTabGroup: "domains",
    access: { host: null, url: null, isLocal: false, urls: [], kind: "none" },
    domainsData: { domains: h.domains },
  }),
}));
vi.mock("@/hooks/useLocalhostForward", () => ({
  useLocalhostForward: () => ({ canForward: false }),
}));
const render = () =>
  renderToStaticMarkup(
    <I18nProvider>
      <ProjectSidebar />
    </I18nProvider>,
  );
beforeEach(() => {
  h.routing = false;
  h.stack = undefined;
  h.live = [];
  h.domains = [{ domain: "app.example.com", verified: false, primary: true, status: "pending" }];
});

it("opens the inline route editor for a private app and compares pending routes with live access", () => {
  h.domains = [];
  h.stack = { confirmed: true, services: {
    web: { target: "fargate" }, db: { target: "postgres" }, migrate: { target: "job" },
  } };
  const sidebar = render();
  expect(sidebar).toContain("Set up routing");
  expect(sidebar).toContain("/projects/project/domains?edit=routing");
  expect(sidebar).not.toContain("Add domain");
  const routes = () => renderToStaticMarkup(<AwsComposeRoutes plan={h.stack!} />);
  expect(routes()).not.toContain("migrate");
  expect(routes()).not.toContain("Saved changes are pending");
  h.stack.services.web = { target: "fargate", path: "/", port: 3000 };
  expect(routes()).toContain("Live · Private");
  expect(routes()).toContain("Saved · Shared address · / → :3000");
  h.live = [{ name: "web", path: "/", port: 3000 }];
  expect(routes()).not.toContain("Saved changes are pending");
  h.stack.services.web = { target: "fargate" };
  expect(routes()).toContain("Live · Shared address · / → :3000");
  expect(routes()).toContain("Saved · Private");
  delete h.stack.services.web;
  expect(render()).not.toContain("Set up routing");
});

it("shows an assigned pending domain instead of claiming that no domain exists", () => {
  const html = render();
  expect(html).toContain("app.example.com");
  expect(html).toContain("Pending");
  expect(html).not.toContain("Add domain");
  expect(html).not.toContain("No domain");
});

it("reflects successful verification even when the initial access URL has not refreshed", () => {
  h.domains[0]!.verified = true;
  h.domains[0]!.status = "active";
  expect(render()).toContain("app.example.com");
  expect(render()).not.toContain("Pending");
});

it("does not invent a visitable URL for a wildcard-only route", () => {
  h.domains[0]!.domain = "*.example.com";
  expect(render()).toContain("Add domain");
  expect(render()).not.toContain('href="https://*.example.com"');
});

it("links to the active operation without queuing another edit intent", () => {
  h.stack = { confirmed: true, services: { web: { target: "fargate" } } };
  h.domains = [];
  h.routing = true;
  const sidebar = render();
  expect(sidebar).toContain("View routing progress");
  expect(sidebar).toContain('href="/projects/project/domains"');
  expect(sidebar).not.toContain("edit=routing");
});
