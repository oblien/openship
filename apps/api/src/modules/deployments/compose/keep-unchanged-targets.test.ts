import { describe, expect, it, vi } from "vitest";
import type { Service } from "@repo/db";
import { routeProjectChanges } from "@repo/platform/engine/modules/deployments/service-changes";

const project = { composePath: null, rootDirectory: null, monorepoSharedPaths: null };
const head = "b".repeat(40);
const service = (name: string, fields: Partial<Service>) => ({
  id: name,
  name,
  kind: "compose" as const,
  enabled: true,
  rootDirectory: null,
  build: null,
  dockerfile: null,
  image: null,
  ...fields,
});
const db = service("db", { image: "postgres:16" });
const app = (name: string) => service(name, { build: ".", dockerfile: name + "/Dockerfile" });
const dockerfile = (content: string) => ({ sha: head, content, size: content.length });

describe("changed service targets (#2115)", () => {
  it("uses the same Compose directory as the builder and keeps image checks in scope", async () => {
    const file = vi.fn();
    const route = await routeProjectChanges(
      { ...project, composePath: "infra/stack.yml" },
      [
        service("web", { build: "../web" }),
        service("api", { build: "./api" }),
        service("disabled", { build: "../web", enabled: false }),
        db,
      ],
      { file },
      "base",
      head,
      ["web/home.html", "infra/api-v2/index.ts"],
    );
    expect(route).toMatchObject({ mode: "services", builds: ["web"], serviceIds: ["web", "db"] });
    expect(file).not.toHaveBeenCalled();
  });

  it("distinguishes a declared Compose directory from shared config and mounted files", async () => {
    const services = [service("web", { build: "./web" }), service("api", { build: "./api" })];
    const plan = (path: string) =>
      routeProjectChanges(
        { ...project, composePath: "deploy/" },
        services,
        { file: vi.fn() },
        "base",
        head,
        [path],
      );
    expect(await plan("deploy/web/page.ts")).toMatchObject({ builds: ["web"] });
    expect(await plan("deploy/compose.yaml")).toEqual({ mode: "all" });
    services[1]!.volumes = ["./web:/data"];
    expect(await plan("deploy/web/page.ts")).toEqual({ mode: "all" });
  });

  it("ignores unrelated files even when the stack has an image-only database", async () => {
    const services = [service("api", { kind: "monorepo", rootDirectory: "./apps/api/" }), db];
    const route = (files: string[]) =>
      routeProjectChanges(project, services, { file: vi.fn() }, "base", head, files);
    expect(await route(["apps/api-docs/index.md"])).toEqual({ mode: "skip" });
    expect(await route(["apps/api/index.ts"])).toMatchObject({ mode: "services", builds: ["api"] });
  });

  it.each(["bun.lock", "infra/stack.yml", "packages/ui/button.ts", "apps/web/openship.json"])(
    "retains full scope for shared configuration %s",
    async (path) => {
      expect(
        await routeProjectChanges(
          { ...project, composePath: "infra/stack.yml", monorepoSharedPaths: ["packages/**"] },
          [app("web"), app("api"), db],
          { file: vi.fn() },
          "base",
          head,
          [path, "web/page.ts"],
        ),
      ).toEqual({ mode: "all" });
    },
  );

  it.each([
    ["apps/web/src/page.tsx", ["web"]],
    ["apps/api/src/main.ts", ["api"]],
    ["apps/web/package.json", ["web", "api"]],
    ["packages/shared/file.ts", ["web", "api"]],
    ["api/Dockerfile", ["api"]],
    ["api/Dockerfile.dockerignore", ["api"]],
  ])("checks shared-context Dockerfile inputs at the exact commit for %s", async (path, builds) => {
    const file = vi.fn(async (path: string) =>
      dockerfile(
        [
          "# syntax=docker/dockerfile:1",
          "FROM node AS builder",
          "COPY --parents apps/*/package.json packages/*/package.json ./",
          "COPY packages/ ./packages/",
          "COPY apps/" + path.split("/")[0] + "/ ./app/",
          "RUN --mount=type=cache,target=/cache npm run build",
          "FROM scratch",
          "COPY --from=builder /app /app",
        ].join("\n"),
      ),
    );
    const route = await routeProjectChanges(
      project,
      [app("web"), app("api"), db],
      { file },
      "base",
      head,
      [path],
    );
    expect(route).toMatchObject({ mode: "services", builds, serviceIds: [...builds, "db"] });
    expect(file).toHaveBeenCalledWith("web/Dockerfile", head, expect.any(AbortSignal));
  });

  it.each([
    "COPY . /app",
    "COPY $APP /app",
    "ADD ../files /app",
    'COPY ["web", "/app"]',
    "RUN --mount=type=bind,target=/src --mount=type=cache,target=/cache make",
    "ONBUILD COPY . /",
    "COPY web/? /app",
    "RUN <<EOF",
  ])("never guesses a subset for ambiguous or broad inputs (%s)", async (instruction) => {
    const file = vi
      .fn()
      .mockResolvedValue(dockerfile("FROM scratch\nCOPY api/ /app\n" + instruction));
    const route = await routeProjectChanges(
      project,
      [app("web"), app("api")],
      { file },
      "base",
      head,
      ["web/index.ts"],
    );
    expect(route).toMatchObject({ mode: "services", builds: ["web", "api"], revision: undefined });
  });
});
