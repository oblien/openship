// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AwsComposeOptions, AwsComposeRoute } from "@repo/core";
import { AwsComposeRoutes, type RoutingEditor } from "./AwsComposeRoutes";

const mock = vi.hoisted(() => ({
  save: vi.fn(),
  invalidate: vi.fn(),
  setProjectData: vi.fn(),
  search: new URLSearchParams(),
  live: [] as AwsComposeRoute[],
  active: "release",
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => mock.search }));
vi.mock("@/lib/api/projects", () => ({
  projectsApi: { updateAwsComposeRoutes: mock.save },
}));
vi.mock("@/lib/api/client", () => ({ getApiErrorMessage: (e: Error) => e.message }));
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: mock.invalidate }));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({
    id: "project",
    projectData: { activeDeploymentId: mock.active, activeAwsRoutes: mock.live },
    servicesData: {
      services: [
        { name: "web", id: "web", ports: ["127.0.0.1:3090:3000"] },
        { name: "api", id: "api", ports: ["8080:80"] },
      ],
    },
    setProjectData: mock.setProjectData,
  }),
}));
let root: Root;
let host: HTMLDivElement;
const button = (name: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name)!;
const toggle = (name: string) =>
  host.querySelector<HTMLButtonElement>('[aria-label="Public HTTPS for ' + name + '"]')!;
async function click(b: HTMLButtonElement) {
  await act(async () => b.click());
}
const base: AwsComposeOptions = {
  confirmed: true,
  services: {
    web: { target: "fargate" },
    api: { target: "fargate" },
    db: { target: "postgres" },
    migrate: { target: "job" },
  },
};
const web = { name: "web", path: "/", port: 3000 };
const site = {
  domain: "demo.cloudfront.net",
  aliases: ["api.example.com"],
  revision: "etag",
  pending: false,
  consoleUrl: "",
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.search = new URLSearchParams();
  mock.live = [];
  mock.active = "release";
  mock.save.mockResolvedValue({ queued: true });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
it("opens directly from a service, defaults to the container port, and confirms first publication", async () => {
  mock.search = new URLSearchParams("edit=routing&service=web");
  await act(async () => root.render(<AwsComposeRoutes plan={base} />));
  expect(host.querySelectorAll("[role=switch]")).toHaveLength(2);
  await click(toggle("web"));
  expect(host.querySelector("input")?.value).toBe("3000");
  expect(button("Save routes").disabled).toBe(true);
  await click(host.querySelector<HTMLButtonElement>("[role=checkbox]")!);
  await click(button("Save routes"));
  expect(mock.save).toHaveBeenCalledWith(
    "project",
    expect.objectContaining({
      deploymentId: "release",
      live: [],
      saved: [],
      routes: [web],
      confirmPublicAccessChange: true,
    }),
  );
  expect(mock.invalidate).toHaveBeenCalledWith("project");
});
it("uses existing aliases, skips deploy and prevents a missing shared root", async () => {
  mock.live = [web];
  const plan: AwsComposeOptions = {
    ...base,
    services: { ...base.services, web: { target: "fargate", port: 3000, path: "/" } },
  };
  await act(async () => root.render(<AwsComposeRoutes plan={plan} site={site} />));
  await click(button("Edit routing"));
  await click(toggle("api"));
  await click(
    host.querySelector<HTMLButtonElement>('[aria-label="Route api.example.com to api"]')!,
  );
  await click(toggle("web"));
  expect(button("Save routes").disabled).toBe(true);
  expect(host.textContent).toContain("root path");
  await click(toggle("web"));
  await click(button("Save routes"));
  expect(mock.save).toHaveBeenCalledWith(
    "project",
    expect.objectContaining({
      routes: [{ name: "api", port: 80, path: "/api", hostnames: ["api.example.com"] }, web],
      confirmPublicAccessChange: false,
    }),
  );
});
it("requires confirmation with the current domain revision before withdrawing HTTPS", async () => {
  mock.live = [web];
  await act(async () =>
    root.render(
      <AwsComposeRoutes
        plan={{ ...base, services: { web: { target: "fargate", port: 3000, path: "/" } } }}
        site={site}
      />,
    ),
  );
  await click(button("Edit routing"));
  await click(toggle("web"));
  expect(host.textContent).toContain("api.example.com");
  expect(button("Make private").disabled).toBe(true);
  await click(host.querySelector<HTMLButtonElement>("[role=checkbox]")!);
  await click(button("Make private"));
  expect(mock.save).toHaveBeenCalledWith(
    "project",
    expect.objectContaining({
      routes: [],
      distributionRevision: "etag",
      confirmPublicAccessChange: true,
    }),
  );
});
it("keeps initial setup for an undeployed draft in the wizard", async () => {
  mock.active = "";
  await act(async () => root.render(<AwsComposeRoutes plan={base} />));
  expect(host.querySelector('a[href*="step=routing"]')).toBeTruthy();
  expect(mock.save).not.toHaveBeenCalled();
});

it("moves the root address to a different service using its own container port", async () => {
  mock.live = [web];
  const plan: AwsComposeOptions = {
    ...base,
    services: { ...base.services, web: { target: "fargate", port: 3000, path: "/" } },
  };
  await act(async () => root.render(<AwsComposeRoutes plan={plan} site={site} />));
  await click(button("Edit routing"));
  await click(host.querySelector<HTMLButtonElement>('[aria-label="Destination for web"]')!);
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) =>
    b.textContent?.includes("api"),
  )!;
  await click(option);
  expect(toggle("web").getAttribute("aria-checked")).toBe("false");
  await click(button("Save routes"));
  expect(mock.save).toHaveBeenCalledWith(
    "project",
    expect.objectContaining({
      routes: [{ name: "api", port: 80, path: "/" }],
      confirmPublicAccessChange: false,
    }),
  );
});

it("opens the same draft from the CloudFront card without resetting unsaved edits", async () => {
  mock.live = [web];
  const ref = createRef<RoutingEditor>();
  const plan: AwsComposeOptions = {
    ...base, services: { ...base.services, web: { target: "fargate", port: 3000, path: "/" } },
  };
  await act(async () => root.render(
    <AwsComposeRoutes ref={ref} plan={plan} site={{ ...site, primaryHostname: site.aliases[0] }} />,
  ));
  await act(async () => ref.current!.editRoute("web"));
  await click(toggle("api"));
  await act(async () => ref.current!.editRoute("web"));
  expect(toggle("api").getAttribute("aria-checked")).toBe("true");
  expect(host.querySelectorAll('[aria-label="Default CloudFront address"]')).toHaveLength(0);
  expect(mock.save).not.toHaveBeenCalled();
});
