// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ServiceIcon, serviceRole } from "./ServiceIcon";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("service icon fallback", () => {
  it.each([
    ["team-dashboard", "dashboard", "globe"],
    ["web", "web", "globe"],
    ["billing_queue", "queue", "workflow"],
    ["queue-consumer", "worker", "workflow"],
    ["nightly-cron", "scheduler", "workflow"],
    ["SMTP", "mail", "mail"],
    ["search", "search", "search"],
    ["storage", "storage", "hard-drive"],
  ])("shares the %s role between node colors and fallback icons", (name, role, icon) => {
    expect(serviceRole(name)).toMatchObject({ role, icon });
  });

  it("uses the image repository only when the service name has no role", () => {
    const image = "registry.example:5000/tools/meilisearch:v1";
    expect(serviceRole("catalog", image)?.role).toBe("search");
    expect(serviceRole("catalog-api", image)?.role).toBe("api");
    expect(serviceRole("research", "registry.example/search/custom:api")).toBeUndefined();
  });

  it.each([
    { kind: "compose", build: "./api" },
    { kind: "monorepo", build: undefined },
  ] as const)("uses the service's role for $kind services built from source", (source) => {
    act(() => root.render(<ServiceIcon service={{ name: "api", ...source }} />));
    expect(host.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe("server");
  });

  it.each([
    { exposed: false, icon: "window" },
    { exposed: true, icon: "globe" },
  ])("handles an unknown service role with exposed=$exposed", ({ exposed, icon }) => {
    act(() => root.render(<ServiceIcon service={{ name: "custom", build: ".", exposed }} />));
    expect(host.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(icon);
  });

  it("keeps a recognized image's brand logo", () => {
    act(() => root.render(<ServiceIcon service={{ name: "db", image: "postgres:16" }} />));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/app-logos/postgresql.svg");
    expect(host.querySelector("[data-icon]")).toBeNull();
  });

  it("uses the same role fallback when the brand logo cannot load", () => {
    act(() => root.render(<ServiceIcon service={{ name: "db", image: "postgres:16" }} className="size-4" />));
    act(() => host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")).toBeNull();
    const icon = host.querySelector("[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("database");
    expect(icon?.getAttribute("class")).toContain("size-4");
  });
});
