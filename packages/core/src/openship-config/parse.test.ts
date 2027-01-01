import { describe, it, expect } from "vitest";
import { parseOpenshipConfig, parseOpenshipConfigJson } from "./parse";

describe("parseOpenshipConfig", () => {
  it.each(["web\nEOF\nprintf injected\n#", "web;id", "$(id)", "two services", "-option"])(
    "rejects unsafe service name %s",
    (name) => {
      const { config, errors } = parseOpenshipConfig({
        services: [{ name, image: "nginx:alpine" }],
      });
      expect(errors.length).toBeGreaterThan(0);
      expect(config?.services ?? []).toEqual([]);
    },
  );
  it("accepts a full, valid config and strips undefined fields", () => {
    const { config, errors, warnings } = parseOpenshipConfig({
      framework: "nextjs",
      packageManager: "pnpm",
      installCommand: "pnpm install",
      buildCommand: "pnpm build",
      outputDirectory: ".next",
      productionPaths: [".next", "public"],
      volumes: ["storage", "uploads:/app/public/uploads"],
      runtime: "docker",
      productionMode: "standalone",
      port: 3000,
      env: { PUBLIC_URL: "https://x", API_KEY: { value: "sk_1", secret: true } },
      domains: ["app.example.com", { domain: "api.example.com", port: 8080, type: "custom" }],
      routes: {
        cleanUrls: true,
        redirects: [{ source: "/old", destination: "/new", permanent: true }],
      },
      resources: { tier: "medium" },
    });
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({
      framework: "nextjs",
      runtime: "docker",
      port: 3000,
      env: { PUBLIC_URL: "https://x", API_KEY: { value: "sk_1", secret: true } },
      resources: { tier: "medium" },
    });
    expect(config?.volumes).toEqual(["storage", "uploads:/app/public/uploads"]);
    // normalized domains: string → object
    expect(config?.domains?.[0]).toEqual({ domain: "app.example.com" });
    expect(config?.domains?.[1]).toMatchObject({
      domain: "api.example.com",
      port: 8080,
      type: "custom",
    });
    // no stray undefined keys
    expect(Object.values(config as object).every((v) => v !== undefined)).toBe(true);
  });

  it("rejects an unknown framework and out-of-range port", () => {
    const { errors } = parseOpenshipConfig({ framework: "coldfusion", port: 99999 });
    expect(errors.some((e) => e.startsWith("framework:"))).toBe(true);
    expect(errors.some((e) => e.startsWith("port:"))).toBe(true);
  });

  it("rejects a bad enum (runtime) and bad resource range", () => {
    const { errors } = parseOpenshipConfig({ runtime: "vm", resources: { cpuCores: 99999 } });
    expect(errors.some((e) => e.startsWith("runtime:"))).toBe(true);
    expect(errors.some((e) => e.includes("resources.cpuCores"))).toBe(true);
  });

  // The bounds here are sanity rails, not the real ceiling — that's the target
  // machine's probed capacity, enforced server-side. A flat 4-core / 8192 MB max
  // used to make a large self-hosted box impossible to describe.
  it("accepts resource values a big self-hosted box can actually back", () => {
    const { errors, config } = parseOpenshipConfig({
      resources: { cpuCores: 32, memoryMb: 131072 },
    });
    expect(errors.filter((e) => e.includes("resources"))).toEqual([]);
    expect(config?.resources).toMatchObject({ cpuCores: 32, memoryMb: 131072 });
  });

  it("accepts 0 (no limit) and the unlimited tier", () => {
    const { errors, config } = parseOpenshipConfig({
      resources: { tier: "unlimited", cpuCores: 0, memoryMb: 0 },
    });
    expect(errors.filter((e) => e.includes("resources"))).toEqual([]);
    expect(config?.resources).toMatchObject({ tier: "unlimited", cpuCores: 0, memoryMb: 0 });
  });

  it("parses per-service resources (parity with compose mem_limit)", () => {
    const { errors, config } = parseOpenshipConfig({
      services: [{ name: "api", image: "x", resources: { memoryMb: 4096 } }],
    });
    expect(errors).toEqual([]);
    expect(config?.services?.[0]?.resources).toMatchObject({ memoryMb: 4096 });
  });

  it("accepts a per-service swap opt-in with a memory limit", () => {
    const { errors, config } = parseOpenshipConfig({
      services: [{ name: "api", image: "x", resources: { memoryMb: 1024, swapDisabled: true } }],
    });
    expect(errors).toEqual([]);
    expect(config?.services?.[0]?.resources).toMatchObject({
      memoryMb: 1024,
      swapDisabled: true,
    });
  });

  it("accepts a per-service swap opt-in inheriting the project memory limit", () => {
    const { errors, config } = parseOpenshipConfig({
      resources: { memoryMb: 2048 },
      services: [{ name: "api", image: "x", resources: { swapDisabled: true } }],
    });
    expect(errors).toEqual([]);
    expect(config?.services?.[0]?.resources?.swapDisabled).toBe(true);
  });

  it("preserves an explicit swap opt-out without requiring memory", () => {
    const { errors, config } = parseOpenshipConfig({
      services: [{ name: "api", image: "x", resources: { swapDisabled: false } }],
    });
    expect(errors).toEqual([]);
    expect(config?.services?.[0]?.resources?.swapDisabled).toBe(false);
  });

  it("rejects swap-disabled services with an explicit zero memory limit", () => {
    const { errors } = parseOpenshipConfig({
      services: [{ name: "api", image: "x", resources: { memoryMb: 0, swapDisabled: true } }],
    });
    expect(errors.some((e) => e.includes("resources.swapDisabled"))).toBe(true);
  });

  it("rejects swap-disabled services with no effective memory limit", () => {
    const { errors } = parseOpenshipConfig({
      services: [{ name: "api", image: "x", resources: { swapDisabled: true } }],
    });
    expect(errors.some((e) => e.includes("resources.swapDisabled"))).toBe(true);
  });

  it("rejects swapDisabled at the project level (it is per-service)", () => {
    const { errors } = parseOpenshipConfig({
      resources: { memoryMb: 1024, swapDisabled: true },
    });
    expect(errors.some((e) => e.includes("resources.swapDisabled"))).toBe(true);
  });

  it("coerces a string port and validates env value shape", () => {
    const ok = parseOpenshipConfig({ port: "8080", env: { A: "1" } });
    expect(ok.errors).toEqual([]);
    expect(ok.config?.port).toBe(8080);
    const bad = parseOpenshipConfig({ env: { A: { secret: true } } }); // missing value
    expect(bad.errors.some((e) => e.includes("env.A.value"))).toBe(true);
  });

  describe("integer and numeric field validation", () => {
    it.each([
      [1, 1],
      [3000, 3000],
      [65535, 65535],
      ["1", 1],
      ["8080", 8080],
      [" 8080 ", 8080],
      ["3000.0", 3000],
      ["+3000.0", 3000],
      ["3000.", 3000],
      ["65535", 65535],
    ])("accepts valid integer port %j as %d", (port, expected) => {
      const { config, errors } = parseOpenshipConfig({ port });
      expect(errors).toEqual([]);
      expect(config?.port).toBe(expected);
    });

    it.each([
      3000.5,
      -3000.5,
      "3000.5",
      "3000.000000000000000001",
      ".5",
      ".",
      "",
      "   ",
      "0x10",
      "1e3",
      "abc",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      true,
    ])("rejects non-integer port %j", (port) => {
      const { config, errors } = parseOpenshipConfig({ port });
      expect(errors).toEqual(["port: must be an integer"]);
      expect(config?.port).toBeUndefined();
    });

    it.each([0, 65536, -1, "0", "0.0", "65536", "-1"])(
      "rejects out-of-range integer port %j",
      (port) => {
        const { config, errors } = parseOpenshipConfig({ port });
        expect(errors).toEqual(["port: must be between 1 and 65535"]);
        expect(config?.port).toBeUndefined();
      },
    );

    it("rejects fractional values on all integer config fields", () => {
      const { config, errors } = parseOpenshipConfig({
        domains: [{ domain: "api.example.com", port: 8080.5 }],
        routes: {
          redirects: [{ source: "/old", destination: "/new", statusCode: 301.5 }],
        },
        resources: { memoryMb: 512.5, diskMb: 1024.5 },
        readiness: { port: 8080.5, timeoutSeconds: 10.5, stabilizationSeconds: 5.5 },
        services: [
          {
            name: "api",
            image: "nginx:alpine",
            healthcheck: { retries: 2.5 },
            resources: { memoryMb: "", diskMb: "   " },
          },
        ],
        monorepo: {
          apps: [{ name: "web", rootDirectory: "apps/web", port: "3000.5" }],
        },
      });
      expect(errors).toEqual([
        "resources.memoryMb: must be an integer",
        "resources.diskMb: must be an integer",
        "domains[0].port: must be an integer",
        "routes.redirects[0].statusCode: must be an integer",
        "readiness.port: must be an integer",
        "readiness.timeoutSeconds: must be an integer",
        "readiness.stabilizationSeconds: must be an integer",
        "services[0].resources.memoryMb: must be an integer",
        "services[0].resources.diskMb: must be an integer",
        "services[0].healthcheck.retries: must be an integer",
        "monorepo.apps[0].port: must be an integer",
      ]);
      expect(config?.domains?.[0]?.port).toBeUndefined();
      expect(config?.resources?.memoryMb).toBeUndefined();
      expect(config?.resources?.diskMb).toBeUndefined();
      expect(config?.monorepo?.apps?.[0]?.port).toBeUndefined();
    });

    it("preserves fractional cpuCores and whole decimal strings while rejecting blank, hex, or exponent strings", () => {
      const ok = parseOpenshipConfig({
        resources: { cpuCores: 0.25, memoryMb: "512.0", diskMb: "-0.0" },
        services: [
          {
            name: "api",
            image: "nginx:alpine",
            healthcheck: { retries: "0.0" },
            resources: { cpuCores: "0.5", memoryMb: "512." },
          },
        ],
      });
      expect(ok.errors).toEqual([]);
      expect(ok.config?.resources).toMatchObject({ cpuCores: 0.25, memoryMb: 512, diskMb: 0 });
      expect(Object.is(ok.config?.resources?.diskMb, 0)).toBe(true);
      expect(ok.config?.services?.[0]?.resources).toMatchObject({ cpuCores: 0.5, memoryMb: 512 });
      expect(ok.config?.services?.[0]?.healthcheck?.retries).toBe(0);

      for (const bad of ["", "   ", "abc", "0x10", "1e3", Number.NaN, Number.POSITIVE_INFINITY]) {
        const { config, errors } = parseOpenshipConfig({ resources: { cpuCores: bad } });
        expect(errors).toEqual(["resources.cpuCores: must be a number"]);
        expect(config?.resources?.cpuCores).toBeUndefined();
      }

      const outOfRange = parseOpenshipConfig({ resources: { cpuCores: 1024.5 } });
      expect(outOfRange.errors).toEqual(["resources.cpuCores: must be between 0 and 1024"]);
    });
  });

  it("validates a service and requires its name", () => {
    const ok = parseOpenshipConfig({
      services: [{ name: "db", image: "postgres:17", ports: ["5432"], restart: "unless-stopped" }],
    });
    expect(ok.errors).toEqual([]);
    expect(ok.config?.services?.[0]).toMatchObject({ name: "db", restart: "unless-stopped" });
    const noName = parseOpenshipConfig({ services: [{ image: "x" }] });
    expect(noName.errors.some((e) => e.includes("requires a `name`"))).toBe(true);
    const badRestart = parseOpenshipConfig({ services: [{ name: "x", restart: "sometimes" }] });
    expect(badRestart.errors.some((e) => e.includes("restart"))).toBe(true);
  });

  it("parses per-service Docker build args with project-env inheritance", () => {
    const { config, errors } = parseOpenshipConfig({
      services: [
        {
          name: "admin",
          build: ".",
          dockerfile: "Dockerfile",
          buildArgs: {
            DATABASE_URI: null,
            NEXT_PUBLIC_API_URL: "https://api.example.com",
          },
        },
      ],
    });

    expect(errors).toEqual([]);
    expect(config?.services?.[0]?.buildArgs).toEqual({
      DATABASE_URI: null,
      NEXT_PUBLIC_API_URL: "https://api.example.com",
    });
  });

  it("rejects invalid native Docker build args before deployment", () => {
    const { config, errors } = parseOpenshipConfig({
      services: [{ name: "admin", build: ".", buildArgs: { "BAD-KEY": "x", PORT: 3000 } }],
    });

    expect(config?.services?.[0]?.buildArgs).toEqual({});
    expect(errors).toEqual([
      "services[0].buildArgs.BAD-KEY: has an invalid build argument name",
      "services[0].buildArgs.PORT: must be a string or null",
    ]);
  });

  it("warns on unknown top-level keys but does not error", () => {
    const { errors, warnings, config } = parseOpenshipConfig({ framework: "vite", nope: 1 });
    expect(errors).toEqual([]);
    expect(warnings.some((w) => w.includes("nope"))).toBe(true);
    expect(config?.framework).toBe("vite");
  });

  it("reports invalid JSON and non-object roots", () => {
    expect(parseOpenshipConfigJson("{ not json").errors[0]).toMatch(/invalid JSON/);
    expect(parseOpenshipConfig([]).config).toBeNull();
    expect(parseOpenshipConfig("x").errors[0]).toMatch(/must be a JSON object/);
  });

  // #641 read this the other way round — that one bad enum nulls the config and
  // discards its valid siblings. It doesn't, and the reporting fix's severity
  // split (whole-file vs field) depends on which of the two actually happens.
  it("keeps the valid fields when one field fails validation", () => {
    const { config, errors } = parseOpenshipConfig({ framework: "nextjs ", port: 8080 });
    expect(config).not.toBeNull();
    expect(config?.port).toBe(8080);
    expect(config?.framework).toBeUndefined();
    expect(errors.some((e) => e.startsWith("framework:"))).toBe(true);
  });

  it("nulls the config ONLY for a syntax error or a non-object root", () => {
    expect(parseOpenshipConfigJson("{ not json").config).toBeNull();
    expect(parseOpenshipConfigJson("null").config).toBeNull();
    expect(parseOpenshipConfigJson("[]").config).toBeNull();
    // An object root always yields a config, however many fields it refused.
    expect(parseOpenshipConfigJson('{"framework":"coldfusion"}').config).toEqual({});
  });

  // The examples printed in the docs/skill must validate cleanly, or the docs
  // are lying. Keep these in sync with reference/openship-json.mdx.
  it("accepts every documented example with no errors", () => {
    const examples = [
      {
        $schema: "x",
        framework: "vite",
        buildCommand: "pnpm build",
        outputDirectory: "dist",
        productionMode: "static",
      },
      {
        $schema: "x",
        framework: "nextjs",
        port: 3000,
        runtime: "docker",
        env: {
          NEXT_PUBLIC_URL: "https://app.acme.com",
          DATABASE_URL: { value: "postgres://…", secret: true },
        },
        domains: ["app.acme.com"],
      },
      {
        $schema: "x",
        services: [
          { name: "web", build: ".", ports: ["3000"], exposed: true, domain: "app.acme.com" },
          {
            name: "db",
            image: "postgres:17",
            volumes: ["pgdata:/var/lib/postgresql/data"],
            env: { POSTGRES_PASSWORD: { value: "…", secret: true } },
            restart: "unless-stopped",
          },
        ],
      },
      {
        $schema: "x",
        monorepo: {
          workspace: { packageManager: "pnpm", prepareCommand: "pnpm install && pnpm codegen" },
          apps: [
            { name: "web", rootDirectory: "apps/web", framework: "nextjs", port: 3000 },
            { name: "api", rootDirectory: "apps/api", framework: "hono", port: 8080 },
          ],
        },
      },
      {
        $schema: "x",
        domains: ["app.acme.com", { domain: "api.acme.com", port: 8080, type: "custom" }],
      },
      { composePath: "deploy/docker-compose/docker-compose.yml" },
    ];
    for (const ex of examples) {
      const { errors } = parseOpenshipConfig(ex);
      expect(errors, JSON.stringify(ex)).toEqual([]);
    }
  });

  describe("monorepo override roots (#873)", () => {
    it.each([
      ["platform/dashboard_web", "./platform/dashboard_web/"],
      [".", "./"],
      ["apps\\web", "apps/web"],
    ])("rejects duplicate monorepo override roots %s and %s (#873)", (first, second) => {
      const { config, errors } = parseOpenshipConfig({
        monorepo: {
          apps: [
            { name: "web", rootDirectory: first },
            { name: "worker", rootDirectory: second },
          ],
        },
      });
      expect(errors).toEqual([
        expect.stringMatching(/monorepo\.apps\[1\]\.rootDirectory: duplicates monorepo\.apps\[0\]/),
      ]);
      expect(config?.monorepo?.apps).toHaveLength(1);
    });
  });

  describe("monorepo exclusion (#1758)", () => {
    it("parses monorepo.exclude as a list of paths", () => {
      const { config, errors } = parseOpenshipConfig({
        monorepo: {
          exclude: ["apps/mobile", "packages/internal-tool"],
        },
      });
      expect(errors).toEqual([]);
      expect(config?.monorepo?.exclude).toEqual(["apps/mobile", "packages/internal-tool"]);
    });

    it("rejects non-array or non-string monorepo.exclude", () => {
      expect(parseOpenshipConfig({ monorepo: { exclude: "apps/mobile" } }).errors).toEqual([
        "monorepo.exclude: must be an array of strings",
      ]);
      expect(parseOpenshipConfig({ monorepo: { exclude: [" "] } }).errors).toEqual([
        "monorepo.exclude[0]: must be a nonempty path",
      ]);
      expect(parseOpenshipConfig({ monorepo: { exclude: [123] } }).errors).toEqual([
        "monorepo.exclude[0]: must be a string",
      ]);
    });

    it("parses enabled: false on monorepo.apps and allows omitting name when disabled", () => {
      const { config, errors } = parseOpenshipConfig({
        monorepo: {
          apps: [
            { rootDirectory: "apps/mobile", enabled: false },
            { name: "web", rootDirectory: "apps/web", enabled: true },
          ],
        },
      });
      expect(errors).toEqual([]);
      expect(config?.monorepo?.apps).toEqual([
        { rootDirectory: "apps/mobile", enabled: false },
        { name: "web", rootDirectory: "apps/web", enabled: true },
      ]);
    });

    it("still requires name when enabled is not false", () => {
      const { errors } = parseOpenshipConfig({
        monorepo: {
          apps: [{ rootDirectory: "apps/web" }],
        },
      });
      expect(errors).toEqual(["monorepo.apps[0]: requires `name` and `rootDirectory`"]);
    });

    it("rejects non-boolean enabled", () => {
      const { errors } = parseOpenshipConfig({
        monorepo: {
          apps: [{ name: "web", rootDirectory: "apps/web", enabled: "false" }],
        },
      });
      expect(errors).toEqual(["monorepo.apps[0].enabled: must be a boolean"]);
    });
  });

  describe("composePath", () => {
    it("round-trips a file path and a directory path", () => {
      for (const composePath of [
        "deploy/docker-compose/docker-compose.yml",
        "deploy/docker-compose",
      ]) {
        const { config, errors, warnings } = parseOpenshipConfig({ composePath });
        expect(errors).toEqual([]);
        expect(warnings).toEqual([]);
        expect(config?.composePath).toBe(composePath);
      }
    });

    it("rejects a non-string", () => {
      const { errors } = parseOpenshipConfig({ composePath: 42 });
      expect(errors).toEqual(["composePath: must be a string"]);
    });

    it("is absent (not undefined-valued) when undeclared", () => {
      const { config } = parseOpenshipConfig({ framework: "nextjs" });
      expect(config && "composePath" in config).toBe(false);
    });
  });

  describe("releaseCommands", () => {
    it("round-trips a list of commands in declared order", () => {
      const releaseCommands = ["php artisan migrate --force", "php artisan db:seed --force"];
      const { config, errors, warnings } = parseOpenshipConfig({ releaseCommands });
      expect(errors).toEqual([]);
      expect(warnings).toEqual([]);
      expect(config?.releaseCommands).toEqual(releaseCommands);
    });

    it("rejects a bare string and a non-string entry", () => {
      expect(parseOpenshipConfig({ releaseCommands: "php artisan migrate" }).errors).toEqual([
        "releaseCommands: must be an array of strings",
      ]);
      expect(parseOpenshipConfig({ releaseCommands: ["ok", 7] }).errors).toEqual([
        "releaseCommands[1]: must be a string",
      ]);
    });

    // Absent must stay distinguishable from `[]` all the way to the column: the
    // phase is opt-in, and an undeclared field has to behave exactly as it did
    // before the field existed.
    it("is absent (not undefined-valued) when undeclared", () => {
      const { config, errors } = parseOpenshipConfig({ framework: "nextjs" });
      expect(errors).toEqual([]);
      expect(config && "releaseCommands" in config).toBe(false);
    });

    it("keeps an explicit empty list as a declared opt-out", () => {
      const { config, errors } = parseOpenshipConfig({ releaseCommands: [] });
      expect(errors).toEqual([]);
      expect(config?.releaseCommands).toEqual([]);
    });
  });

  describe("readiness", () => {
    it("round-trips every field", () => {
      const readiness = {
        enabled: true,
        path: "/healthz",
        port: 8080,
        timeoutSeconds: 90,
        stabilization: true,
        stabilizationSeconds: 30,
        onFailure: "fail" as const,
      };
      const { config, errors, warnings } = parseOpenshipConfig({ readiness });
      expect(errors).toEqual([]);
      expect(warnings).toEqual([]);
      expect(config?.readiness).toEqual(readiness);
    });

    // The whole feature is opt-in, so "undeclared" has to stay distinguishable
    // from "declared off" all the way down to the persisted column.
    it("is absent (not undefined-valued) when undeclared", () => {
      const { config } = parseOpenshipConfig({ framework: "nextjs" });
      expect(config && "readiness" in config).toBe(false);
    });

    it("accepts an empty object as a legal no-op", () => {
      const { config, errors } = parseOpenshipConfig({ readiness: {} });
      expect(errors).toEqual([]);
      expect(config?.readiness).toEqual({
        enabled: undefined,
        path: undefined,
        port: undefined,
        timeoutSeconds: undefined,
        stabilization: undefined,
        stabilizationSeconds: undefined,
        onFailure: undefined,
      });
    });

    it("rejects a non-object", () => {
      const { errors } = parseOpenshipConfig({ readiness: true });
      expect(errors).toEqual(["readiness: must be an object"]);
    });

    it("rejects an unknown onFailure action", () => {
      const { errors } = parseOpenshipConfig({ readiness: { onFailure: "destroy" } });
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join(" ")).toContain("readiness.onFailure");
    });

    it("rejects out-of-range timeouts rather than silently clamping", () => {
      const { errors } = parseOpenshipConfig({
        readiness: { timeoutSeconds: 0, stabilizationSeconds: 9999 },
      });
      expect(errors.join(" ")).toContain("readiness.timeoutSeconds");
      expect(errors.join(" ")).toContain("readiness.stabilizationSeconds");
    });

    it("parses a PER-SERVICE readiness gate alongside the docker healthcheck", () => {
      const { config, errors } = parseOpenshipConfig({
        readiness: { stabilization: true },
        services: [
          {
            name: "api",
            image: "x",
            healthcheck: { test: "curl -f localhost/health" },
            readiness: { enabled: true, path: "/ready", onFailure: "fail" },
          },
        ],
      });
      expect(errors).toEqual([]);
      // Both coexist on one service: the daemon-run command AND the deploy gate.
      expect(config?.services?.[0]?.healthcheck?.test).toBe("curl -f localhost/health");
      expect(config?.services?.[0]?.readiness).toMatchObject({
        enabled: true,
        path: "/ready",
        onFailure: "fail",
      });
      // The project-level one is independent of the per-service override.
      expect(config?.readiness).toMatchObject({ stabilization: true });
    });

    it("validates a per-service readiness gate with the same rules", () => {
      const { errors } = parseOpenshipConfig({
        services: [{ name: "api", image: "x", readiness: { onFailure: "destroy" } }],
      });
      expect(errors.join(" ")).toContain("services[0].readiness.onFailure");
    });

    it("is not confused with a compose service's docker healthcheck", () => {
      // Different layers, similar names: `services[].healthcheck` is the Docker
      // HEALTHCHECK directive; top-level `readiness` is Openship's deploy gate.
      const { config, errors } = parseOpenshipConfig({
        readiness: { enabled: true },
        services: [{ name: "db", image: "postgres:16", healthcheck: { test: "pg_isready" } }],
      });
      expect(errors).toEqual([]);
      expect(config?.readiness?.enabled).toBe(true);
      expect(config?.services?.[0]?.healthcheck?.test).toBe("pg_isready");
    });

    it("normalizes whitespace around compose durations and bare seconds for healthcheck timings", () => {
      const { config, errors } = parseOpenshipConfig({
        services: [
          {
            name: "db",
            image: "postgres:16",
            healthcheck: { test: "pg_isready", interval: " 10s ", timeout: "\t1m30s", startPeriod: "30 " },
          },
        ],
      });
      expect(errors).toEqual([]);
      expect(config?.services?.[0]?.healthcheck).toMatchObject({
        interval: "10s",
        timeout: "1m30s",
        startPeriod: "30",
      });
    });

    // The runtime treats an unreadable duration as unset, so these used to fall
    // back to Docker's defaults while `openship config validate` passed.
    it.each(["interval", "timeout", "startPeriod"])("rejects a healthcheck %s the runtime can't read", (field) => {
      for (const value of ["30 seconds", "5sec", "1m30", "soon", " "]) {
        const { config, errors } = parseOpenshipConfig({
          services: [{ name: "db", image: "postgres:16", healthcheck: { test: "pg_isready", [field]: value } }],
        });
        expect(errors.some((e) => e.startsWith(`services[0].healthcheck.${field}:`)), value).toBe(true);
        expect((config?.services?.[0]?.healthcheck as Record<string, unknown> | undefined)?.[field]).toBeUndefined();
      }
    });
  });

  describe("roles (#935)", () => {
    it("reports a missing role kind instead of silently discarding the worker", () => {
      const { config, errors } = parseOpenshipConfig({
        roles: [{ name: "jobs", command: "bin/jobs" }],
      });
      expect(errors).toContain("roles[0].kind: is required");
      expect(config?.roles).toEqual([]);
    });

    it.each(["name", "command"])("rejects a whitespace-only role %s", (field) => {
      const { errors } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", [field]: " \t\n " }],
      });
      expect(errors.some((error) => error.startsWith(`roles[0].${field}:`))).toBe(true);
    });

    it.each([undefined, "", " \t\n "])(
      "rejects an exec health check without a usable command (%j)",
      (command) => {
        const { errors } = parseOpenshipConfig({
          roles: [
            {
              name: "jobs",
              kind: "worker",
              command: "bin/jobs",
              health: { kind: "exec", command },
            },
          ],
        });
        expect(errors.some((error) => error.startsWith("roles[0].health.command:"))).toBe(true);
      },
    );

    it("rejects a replica count that cannot be represented exactly", () => {
      const { errors } = parseOpenshipConfig({
        roles: [
          {
            name: "jobs",
            kind: "worker",
            command: "bin/jobs",
            replicas: Number.MAX_SAFE_INTEGER + 1,
          },
        ],
      });
      expect(errors.some((error) => error.startsWith("roles[0].replicas:"))).toBe(true);
    });

    it("preserves meaningful command whitespace while validating non-empty content", () => {
      const command = "  exec bin/jobs\n";
      const healthCommand = "  test -f /tmp/worker-ready\n";
      const { config, errors } = parseOpenshipConfig({
        roles: [
          {
            name: "jobs",
            kind: "worker",
            command,
            health: { kind: "exec", command: healthCommand },
          },
        ],
      });
      expect(errors).toEqual([]);
      expect(config?.roles?.[0]?.command).toBe(command);
      expect(config?.roles?.[0]?.health?.command).toBe(healthCommand);
    });

    it("parses a valid worker role with health and replicas", () => {
      const { config, errors } = parseOpenshipConfig({
        roles: [
          {
            name: "jobs",
            kind: "worker",
            command: "bin/jobs",
            replicas: 2,
            health: { kind: "process" },
          },
        ],
      });
      expect(errors).toEqual([]);
      expect(config?.roles).toEqual([
        {
          name: "jobs",
          kind: "worker",
          command: "bin/jobs",
          replicas: 2,
          health: { kind: "process" },
        },
      ]);
    });

    it("warns that `when` and `unless` are ignored on an openship.json role", () => {
      const horizon = { deps: ["laravel/horizon"] };
      const { config, errors, warnings } = parseOpenshipConfig({
        roles: [
          { name: "queue", kind: "worker", command: "php artisan queue:work", unless: horizon },
          { name: "horizon", kind: "worker", command: "php artisan horizon", when: horizon },
          { name: "cron", kind: "scheduler", command: "bin/cron", when: {}, unless: {} },
          { name: "jobs", kind: "worker", command: "bin/jobs" },
        ],
      });
      expect(errors).toEqual([]);
      expect(config?.roles?.map((role) => role.name)).toEqual(["queue", "horizon", "cron", "jobs"]);
      expect(config?.roles?.some((role) => "when" in role || "unless" in role)).toBe(false);
      expect(warnings).toEqual([
        'roles[0] ("queue"): `unless` applies only to stack presets and is ignored, so this role always runs',
        'roles[1] ("horizon"): `when` applies only to stack presets and is ignored, so this role always runs',
        'roles[2] ("cron"): `when` and `unless` apply only to stack presets and are ignored, so this role always runs',
      ]);
    });

    it("an absent `roles` field parses byte-identical to a config with none declared", () => {
      const withoutRoles = parseOpenshipConfig({ framework: "rails" });
      expect(withoutRoles.config).not.toHaveProperty("roles");
      expect(withoutRoles.errors).toEqual([]);
    });

    it("roles: [] is a valid explicit opt-out", () => {
      const { config, errors } = parseOpenshipConfig({ roles: [] });
      expect(errors).toEqual([]);
      expect(config?.roles).toEqual([]);
    });

    it("rejects a role with kind: web - web is derived from startCommand", () => {
      const { errors, config } = parseOpenshipConfig({
        roles: [{ name: "web", kind: "web", command: "bin/rails server" }],
      });
      expect(errors.some((e) => e.startsWith("roles[0].kind"))).toBe(true);
      expect(config?.roles).toEqual([]);
    });

    it("rejects a role with an empty or missing name", () => {
      const { errors } = parseOpenshipConfig({
        roles: [
          { kind: "worker", command: "bin/jobs" },
          { name: "", kind: "worker", command: "bin/jobs" },
        ],
      });
      expect(errors.filter((e) => e.includes("requires a non-empty `name`")).length).toBe(2);
    });

    it("rejects duplicate role names", () => {
      const { errors, config } = parseOpenshipConfig({
        roles: [
          { name: "jobs", kind: "worker", command: "bin/jobs" },
          { name: "jobs", kind: "worker", command: "bin/other" },
        ],
      });
      expect(errors.some((e) => e.includes('duplicates role "jobs"'))).toBe(true);
      expect(config?.roles).toEqual([{ name: "jobs", kind: "worker", command: "bin/jobs" }]);
    });

    it("rejects a missing or empty command", () => {
      const { errors } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "" }],
      });
      expect(errors.some((e) => e.includes("requires a non-empty `command`"))).toBe(true);
    });

    it("rejects a non-integer or sub-1 replicas count", () => {
      const { errors: e1 } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", replicas: 1.5 }],
      });
      expect(e1.some((e) => e.includes("roles[0].replicas"))).toBe(true);

      const { errors: e2 } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", replicas: 0 }],
      });
      expect(e2.some((e) => e.includes("roles[0].replicas"))).toBe(true);
    });

    it("rejects replicas > 1 on a scheduler role instead of capping it", () => {
      const { errors } = parseOpenshipConfig({
        roles: [{ name: "cron", kind: "scheduler", command: "bin/cron", replicas: 3 }],
      });
      expect(errors.some((e) => e.includes("roles[0].replicas") && e.includes("scheduler"))).toBe(
        true,
      );
    });

    it("rejects replicas > 1 on a singleton worker, accepts replicas: 1", () => {
      const { errors } = parseOpenshipConfig({
        roles: [
          { name: "jobs", kind: "worker", command: "bin/jobs", singleton: true, replicas: 2 },
        ],
      });
      expect(errors.some((e) => e.includes("roles[0].replicas") && e.includes("singleton"))).toBe(
        true,
      );

      const { errors: ok, config } = parseOpenshipConfig({
        roles: [
          { name: "jobs", kind: "worker", command: "bin/jobs", singleton: true, replicas: 1 },
        ],
      });
      expect(ok).toEqual([]);
      expect(config?.roles?.[0]?.replicas).toBe(1);
    });

    it.each(["Jobs", "jobs_1", "-jobs", "jobs-", "my worker", "jobs.1", "é", "a".repeat(64)])(
      "rejects the non-DNS-label role name %j",
      (name) => {
        const { errors } = parseOpenshipConfig({
          roles: [{ name, kind: "worker", command: "bin/jobs" }],
        });
        expect(errors.some((e) => e.startsWith("roles[0].name:") && e.includes("DNS label"))).toBe(
          true,
        );
      },
    );

    it.each(["a", "jobs", "queue-2", "0", "a-b-c", "a".repeat(63)])(
      "accepts the DNS-label role name %j",
      (name) => {
        const { errors, config } = parseOpenshipConfig({
          roles: [{ name, kind: "worker", command: "bin/jobs" }],
        });
        expect(errors).toEqual([]);
        expect(config?.roles?.[0]?.name).toBe(name);
      },
    );

    it("accepts replicas up to 100 and rejects 101", () => {
      const { errors: ok, config } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", replicas: 100 }],
      });
      expect(ok).toEqual([]);
      expect(config?.roles?.[0]?.replicas).toBe(100);

      const { errors } = parseOpenshipConfig({
        roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", replicas: 101 }],
      });
      expect(errors.some((e) => e.startsWith("roles[0].replicas:") && e.includes("100"))).toBe(
        true,
      );
    });

    it("rejects health.kind http for roles and accepts process and exec", () => {
      const { errors } = parseOpenshipConfig({
        roles: [
          {
            name: "jobs",
            kind: "worker",
            command: "bin/jobs",
            health: { kind: "http", path: "/up" },
          },
        ],
      });
      expect(
        errors.some((e) => e.startsWith("roles[0].health.kind") && e.includes("portless")),
      ).toBe(true);

      const { errors: ok } = parseOpenshipConfig({
        roles: [
          { name: "a", kind: "worker", command: "x", health: { kind: "process" } },
          { name: "b", kind: "worker", command: "y", health: { kind: "exec", command: "true" } },
        ],
      });
      expect(ok).toEqual([]);
    });

    it("accepts SIG names and positive integers for stopSignal", () => {
      for (const stopSignal of ["SIGTERM", "SIGQUIT", "SIGUSR1", "3"]) {
        const { errors, config } = parseOpenshipConfig({
          roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", stopSignal }],
        });
        expect(errors).toEqual([]);
        expect(config?.roles?.[0]?.stopSignal).toBe(stopSignal);
      }
    });

    it("rejects an invalid stopSignal", () => {
      for (const stopSignal of ["", "term", "SIG", "SIG TERM", "0", "-1", "1.5", 9]) {
        const { errors } = parseOpenshipConfig({
          roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", stopSignal }],
        });
        expect(errors.some((e) => e.includes("roles[0].stopSignal"))).toBe(true);
      }
    });

    it("accepts compose durations and bare seconds for stopGracePeriod", () => {
      for (const stopGracePeriod of [
        "90",
        "1.5",
        "90s",
        "10m",
        "1m30s",
        "500ms",
        "2h",
        "100us",
        "100µs",
        "5ns",
        "+90s",
        ".5s",
        "1.s",
        "1d",
        "1w",
        "100μs",
      ]) {
        const { errors, config } = parseOpenshipConfig({
          roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", stopGracePeriod }],
        });
        expect(errors).toEqual([]);
        expect(config?.roles?.[0]?.stopGracePeriod).toBe(stopGracePeriod);
      }
    });

    it("rejects a stopGracePeriod that would parse to nothing", () => {
      for (const stopGracePeriod of ["", "soon", "10x", "s", "1m30", "10 m", "-5s", 30]) {
        const { errors } = parseOpenshipConfig({
          roles: [{ name: "jobs", kind: "worker", command: "bin/jobs", stopGracePeriod }],
        });
        expect(errors.some((e) => e.includes("roles[0].stopGracePeriod"))).toBe(true);
      }
    });

    it("forces singleton true for a scheduler role regardless of what was declared", () => {
      const { config, errors } = parseOpenshipConfig({
        roles: [{ name: "cron", kind: "scheduler", command: "bin/cron", singleton: false }],
      });
      expect(errors).toEqual([]);
      expect(config?.roles?.[0]?.singleton).toBe(true);
    });

    it("rejects an unknown role kind and an unknown health kind", () => {
      const { errors } = parseOpenshipConfig({
        roles: [
          { name: "jobs", kind: "batch", command: "bin/jobs" },
          { name: "cron", kind: "scheduler", command: "bin/cron", health: { kind: "tcp" } },
        ],
      });
      expect(errors.some((e) => e.startsWith("roles[0].kind"))).toBe(true);
      expect(errors.some((e) => e.startsWith("roles[1].health.kind"))).toBe(true);
    });

    it("rejects `roles` that isn't an array", () => {
      const { errors } = parseOpenshipConfig({ roles: { name: "jobs" } });
      expect(errors.some((e) => e.startsWith("roles:"))).toBe(true);
    });
  });

  describe("optimize", () => {
    it("omits optimize when absent (defaults OFF)", () => {
      const { config, errors } = parseOpenshipConfig({ framework: "laravel" });
      expect(errors).toEqual([]);
      expect(config).not.toHaveProperty("optimize");
    });

    it("accepts optimize: true", () => {
      const { config, errors } = parseOpenshipConfig({ framework: "laravel", optimize: true });
      expect(errors).toEqual([]);
      expect(config?.optimize).toBe(true);
    });

    it("accepts optimize: false", () => {
      const { config, errors } = parseOpenshipConfig({ framework: "laravel", optimize: false });
      expect(errors).toEqual([]);
      expect(config?.optimize).toBe(false);
    });

    it("rejects a non-boolean optimize", () => {
      const { errors } = parseOpenshipConfig({ optimize: "yes" });
      expect(errors.some((e) => e.startsWith("optimize:"))).toBe(true);
    });
  });
});


describe("automatic deploy path overrides", () => {
  it("accepts repo-relative includes and exclusions", () => {
    const parsed = parseOpenshipConfig({
      autoDeployPaths: { include: ["apps/web/**", "shared/**"], exclude: ["**/*.md"] },
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.config?.autoDeployPaths).toEqual({
      include: ["apps/web/**", "shared/**"],
      exclude: ["**/*.md"],
    });
  });
  it("bounds pattern counts and rejects wrong types", () => {
    for (const autoDeployPaths of [
      { include: Array(51).fill("src/**") },
      { exclude: "src/**" },
      [],
    ])
      expect(parseOpenshipConfig({ autoDeployPaths }).errors.length).toBeGreaterThan(0);
  });
});


describe("routes.spaFallback", () => {
  it.each([true, false])("preserves %s", (spaFallback) => {
    const { config, errors } = parseOpenshipConfig({ routes: { spaFallback } });
    expect(errors).toEqual([]);
    expect(config?.routes?.spaFallback).toBe(spaFallback);
  });
  it("rejects a non-boolean setting", () => {
    expect(parseOpenshipConfig({ routes: { spaFallback: "false" } }).errors).toContain("routes.spaFallback: must be a boolean");
  });
});
