import { dockerBuildSecrets, BUILD_ENV_SOURCE } from "./docker-build-secrets";
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDockerfile } from "./docker-build-plan";
import type { BuildConfig } from "../types";

// generateDockerfile reads only a handful of fields; a partial cast keeps the
// fixtures readable (same pattern as deploy-pipeline.test.ts).
function config(over: Partial<BuildConfig>): BuildConfig {
  return {
    sessionId: "test-build",
    buildImage: "node:22",
    runtimeImage: "node:22",
    installCommand: "",
    buildCommand: "",
    startCommand: "node index.js",
    port: 3000,
    stack: "node",
    envVars: {},
    ...over,
  } as unknown as BuildConfig;
}

const PHP_START = 'SERVER_NAME=":$PORT" exec frankenphp run --config /etc/frankenphp/Caddyfile';

function phpConfig(over: Partial<BuildConfig> = {}): BuildConfig {
  return config({
    buildImage: "php:8.4-cli",
    runtimeImage: "dunglas/frankenphp:1-php8.4-bookworm",
    installCommand: "composer install --no-dev --optimize-autoloader",
    outputDirectory: "public",
    startCommand: PHP_START,
    port: 8000,
    stack: "laravel",
    packageManager: "composer",
    ...over,
  });
}

describe("explicit Bun runtime selection", () => {
  it("uses the selected Bun in workspace preparation, dependency installation and the final stage", () => {
    const df = generateDockerfile(config({
      stack: "nextjs", packageManager: "bun",
      buildImage: "oven/bun:1.4.4-alpine", runtimeImage: "oven/bun:1.4.4-alpine",
      runtimeImageOverride: true,
      workspacePrepareCommand: "bun install --frozen-lockfile",
      installCommand: "bun install --frozen-lockfile", buildCommand: "bun run build",
      startCommand: "bun run start",
    }));
    expect(df).toContain("FROM oven/bun:1.4.4-alpine AS builder");
    expect(df).toContain("FROM oven/bun:1.4.4-alpine AS runtime");
    const runs = df.split("\n").filter((line) => line.startsWith("RUN") && line.includes("bun install"));
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toContain("OPENSHIP_BUILD_PACKAGE_MANAGER_VERSION='1.4.4'");
  });
  it("leaves repository toolchain selection intact when there is no explicit runtime override", () => {
    const df = generateDockerfile(config({
      stack: "nextjs", packageManager: "bun", buildImage: "oven/bun:1.4.4", runtimeImage: "oven/bun:1.4.4",
      installCommand: "bun install",
    }));
    expect(df).not.toContain("OPENSHIP_BUILD_PACKAGE_MANAGER_VERSION='1.4.4'");
  });
  it.each(["npm", "pnpm", "yarn"])("does not use the Node runtime version as the %s version", (packageManager) => {
    const df = generateDockerfile(config({
      packageManager,
      buildImage: "node:22.22.2-alpine", runtimeImage: "node:22.22.2-alpine",
      runtimeImageOverride: true,
      installCommand: `${packageManager} install`,
    }));
    expect(df).toContain("FROM node:22.22.2-alpine AS runtime");
    expect(df).toContain("OPENSHIP_BUILD_PACKAGE_MANAGER_VERSION=''");
    expect(df).not.toContain("OPENSHIP_BUILD_PACKAGE_MANAGER_VERSION='22.22.2'");
  });
});

describe("generateDockerfile — PHP branch", () => {
  it("runs custom PHP image setup as root and keeps the runtime unprivileged", () => {
    const custom = generateDockerfile(
      phpConfig({
        buildImage: "example/php-builder:8.4",
        runtimeImage: "example/php-frankenphp:8.4",
        runtimeImageOverride: true,
      }),
    );
    expect(custom).toContain("FROM example/php-builder:8.4 AS builder\nUSER root\n");
    expect(custom).toContain("FROM example/php-frankenphp:8.4 AS runtime\nUSER root\n");
    expect(custom).not.toContain("zz-openship.ini");
    // Docker uses the last USER directive for the running container.
    expect(custom.match(/^USER .+$/gm)?.at(-1)).toBe("USER www-data");
  });

  it("checks both selected stages and the actual Composer platform", () => {
    const selected = generateDockerfile(phpConfig({ runtimeVersion: "8.3", buildImage: "php:8.3-cli-bookworm", runtimeImage: "dunglas/frankenphp:1-php8.3-bookworm" }));
    expect(selected.match(/RUN php -r/g)).toHaveLength(2);
    expect(selected.match(/check-platform-reqs --no-dev/g)).toHaveLength(2);
    expect(selected).toContain("env -u COMPOSER_IGNORE_PLATFORM_REQ -u COMPOSER_IGNORE_PLATFORM_REQS");
    expect(selected).toContain("rm -f /tmp/openship-composer");
    expect(generateDockerfile(phpConfig())).not.toContain("check-platform-reqs");
  });
  it("refuses a mismatched builder or a recipe that cannot honor the version", () => {
    expect(() => generateDockerfile(phpConfig({ runtimeVersion: "8.3" }))).toThrow(/uses PHP 8.4/);
    expect(() => generateDockerfile(phpConfig({ runtimeVersion: "8.4", dockerfilePath: "Dockerfile" }))).toThrow(/your own Dockerfile/);
    expect(() => generateDockerfile(phpConfig({ runtimeVersion: "8.4", isStatic: true }))).toThrow(/generated PHP Docker/);
  });
  const df = generateDockerfile(phpConfig());

  it("builds on php-cli with Composer pulled in", () => {
    expect(df).toContain("FROM php:8.4-cli AS builder");
    expect(df).toContain("COPY --from=composer:2 /usr/bin/composer /usr/bin/composer");
    expect(df).toContain("composer install --no-dev --optimize-autoloader");
  });

  it("installs the same extension set in BOTH stages, not just pdo_mysql", () => {
    const installs = df.match(/RUN install-php-extensions [^\n]+/g) ?? [];
    expect(installs).toHaveLength(2);
    expect(installs[0]).toBe(installs[1]);
    for (const ext of [
      "pdo_pgsql",
      "pdo_mysql",
      "redis",
      "pcntl",
      "intl",
      "gd",
      "exif",
      "opcache",
    ]) {
      expect(installs[0]).toContain(ext);
    }
  });

  it("caches the extension layer by installing it before the source copy", () => {
    const lines = df.split("\n");
    const extIdx = lines.findIndex((l) => l.startsWith("RUN install-php-extensions"));
    const copyIdx = lines.findIndex((l) => l === "COPY . /workspace");
    expect(extIdx).toBeGreaterThan(-1);
    expect(extIdx).toBeLessThan(copyIdx);
  });

  it("runs on FrankenPHP as a non-root user with Caddy's dirs made writable", () => {
    expect(df).toContain("FROM dunglas/frankenphp:1-php8.4-bookworm AS runtime");
    expect(df).toContain("COPY --from=builder --chown=www-data:www-data /workspace /app");
    expect(df).toContain("chown -R www-data:www-data /data/caddy /config/caddy");
    expect(df).toContain("USER www-data");
  });

  it("sets PHP upload defaults before the project configures its runtime", () => {
    const dockerfile = generateDockerfile(phpConfig({ runtimeInstallCommand: "echo project-setup" }));
    const [builder, runtime] = dockerfile.split(" AS runtime\n");
    expect(builder).not.toContain("zz-openship.ini");
    const lines = runtime!.split("\n");
    const ini = lines.findIndex(line => line.includes("zz-openship.ini"));
    expect(lines[ini]).toContain("'upload_max_filesize = 50M' 'post_max_size = 50M'");
    expect(lines[ini]).toContain('"$PHP_INI_DIR/conf.d/zz-openship.ini"');
    expect(ini).toBeGreaterThan(lines.indexOf("USER root"));
    expect(lines.indexOf('RUN ["/bin/sh","-c","echo project-setup"]')).toBeGreaterThan(ini);
    expect(lines.findIndex(line => line.startsWith("COPY --from=builder --chown="))).toBeGreaterThan(ini);
  });

  it("serves the project's output directory as the docroot", () => {
    expect(df).toContain("ENV SERVER_ROOT=public/");
    const renamed = generateDockerfile(
      phpConfig({ outputDirectory: "web", buildCommand: "npm i --force && npm run build" }),
    );
    expect(renamed).toContain("ENV SERVER_ROOT=web/");
    expect(renamed).toContain("COPY --from=assets --chown=www-data:www-data /workspace/web /app/web");
  });

  it("drops the fpm+nginx machinery entirely", () => {
    expect(df).not.toContain("nginx");
    expect(df).not.toContain("php-fpm");
    expect(df).not.toContain("envsubst");
    expect(df).not.toContain("fastcgi_pass");
    expect(df).not.toContain("docker-php-ext-install");
  });

  it("launches frankenphp via exec so SIGTERM reaches it, not a dev server", () => {
    expect(df).toContain(`CMD ["sh", "-c", ${JSON.stringify(PHP_START)}]`);
    expect(df).not.toContain("php artisan serve");
  });

  it("emits no asset stage when the project has no JS build", () => {
    expect(df).not.toContain("AS assets");
    expect(df).not.toContain("node:22-bookworm-slim");
  });
});

describe("generateDockerfile — PHP with a JS asset pipeline", () => {
  const df = generateDockerfile(phpConfig({ buildCommand: "npm i --force && npm run build" }));

  it("compiles assets in a Node stage (php:*-cli has no node) and copies the docroot forward", () => {
    expect(df).toContain("FROM node:22-bookworm-slim AS assets");
    expect(df).toContain("npm run build");
    expect(df).toContain(
      "COPY --from=assets --chown=www-data:www-data /workspace/public /app/public",
    );
  });

  it("keeps composer out of the asset stage and the asset build out of the composer stage", () => {
    const assetsStage = df.slice(df.indexOf("AS assets"), df.indexOf("AS runtime"));
    expect(assetsStage).not.toContain("composer");
    const builderStage = df.slice(df.indexOf("AS builder"), df.indexOf("AS assets"));
    expect(builderStage).not.toContain("npm run build");
  });

  it("builds assets from the installed workspace, including Composer package assets", () => {
    const assets = df.slice(df.indexOf("AS assets"), df.indexOf("AS runtime"));
    expect(assets).toContain("COPY --from=builder /workspace /workspace");
    expect(assets).not.toContain("COPY . /workspace");
    expect(assets.indexOf("COPY --from=builder")).toBeLessThan(assets.indexOf("npm run build"));
  });

  it("keeps the whole workspace and builds in the selected monorepo application", () => {
    const output = generateDockerfile(phpConfig({ rootDirectory: "apps/web", buildCommand: "npm run build" }));
    const assets = output.slice(output.indexOf("AS assets"), output.indexOf("AS runtime"));
    expect(assets).toContain("COPY --from=builder /workspace /workspace");
    expect(assets).toContain("WORKDIR /workspace/apps/web");
  });

  it("does not require a vendor directory when the installation step is disabled", () => {
    const output = generateDockerfile(phpConfig({ installCommand: "", buildCommand: "npm run build" }));
    const assets = output.slice(output.indexOf("AS assets"), output.indexOf("AS runtime"));
    expect(assets).not.toContain("/vendor");
    expect(assets).toContain("npm run build");
  });

  it("preludes corepack for a non-npm package manager in the asset stage", () => {
    const pnpm = generateDockerfile(phpConfig({ buildCommand: "pnpm install && pnpm build" }));
    // The project PM is `composer`, so the prelude has to come from the command.
    expect(pnpm).toContain("COREPACK_DEFAULT_TO_LATEST=0");
    expect(pnpm).toContain("pnpm-lock.yaml");
  });
});

describe("generateDockerfile — non-PHP is unaffected", () => {
  it("a same-image Node build stays single-stage with no nginx", () => {
    const df = generateDockerfile(config({ buildImage: "node:22", runtimeImage: "node:22" }));
    expect(df).toContain("FROM node:22");
    expect(df).not.toContain("nginx");
    expect(df).not.toContain("AS builder"); // single stage
  });

  it("still runs install and build in one RUN layer", () => {
    const df = generateDockerfile(
      config({
        buildImage: "node:22",
        runtimeImage: "node:22-slim",
        installCommand: "npm i --force",
        buildCommand: "npm run build",
      }),
    );
    const runLines = df.split("\n").filter((l) => l.startsWith("RUN ") && !l.includes(".env.example") && !l.includes("eval(Buffer.from"));
    expect(runLines).toHaveLength(1);
    expect(runLines[0]).toContain("npm i --force");
    expect(runLines[0]).toContain("npm run build");
  });
});

// A detected build/start command can name a dependency binary directly — the
// registry's nextjs default is literally `next build` / `next start`, and a
// package.json script says the same. `npm run` / `bun run` resolve those by
// prepending node_modules/.bin; a Dockerfile RUN and a container CMD do not, so
// the recipe has to. Without this the docker build strategy failed 100% of
// Next+Bun deploys with `next: not found`, exit 127 (openship#623).
describe("generateDockerfile — node_modules/.bin on PATH (#623)", () => {
  const bunNext = (over: Partial<BuildConfig> = {}) =>
    config({
      buildImage: "oven/bun:latest",
      runtimeImage: "oven/bun:latest",
      packageManager: "bun",
      installCommand: "bun install",
      buildCommand: "next build",
      startCommand: "next start",
      stack: "nextjs",
      ...over,
    });

  it("puts the project's bin dir on PATH for a single-stage bun build", () => {
    const df = generateDockerfile(bunNext());
    expect(df).toContain('ENV PATH="/workspace/node_modules/.bin:$PATH"');
  });

  it("declares PATH before the build RUN, so the bare binary resolves", () => {
    const df = generateDockerfile(bunNext());
    const lines = df.split("\n");
    const envIdx = lines.findIndex((l) => l.startsWith("ENV PATH="));
    const runIdx = lines.findIndex((l) => l.startsWith("RUN ") && l.includes("next build"));
    expect(envIdx).toBeGreaterThanOrEqual(0);
    expect(runIdx).toBeGreaterThanOrEqual(0);
    expect(envIdx).toBeLessThan(runIdx);
  });

  it("covers the CMD too — a bare `next start` would otherwise crash-loop at boot", () => {
    // Single stage: the build stage IS the runtime stage, so the one ENV serves both.
    const df = generateDockerfile(bunNext());
    expect(df).toContain('CMD ["sh", "-c", "exec sh .openship-start.sh"]');
    expect(df.indexOf("ENV PATH=")).toBeLessThan(df.indexOf("CMD "));
  });

  it("declares PATH ahead of COPY so the layer survives every source change", () => {
    const df = generateDockerfile(bunNext());
    const lines = df.split("\n");
    expect(lines.findIndex((l) => l.startsWith("ENV PATH="))).toBeLessThan(
      lines.findIndex((l) => l.startsWith("COPY . /workspace")),
    );
  });

  it("adds the hoisted workspace root as well for a monorepo sub-app, nearest first", () => {
    const df = generateDockerfile(bunNext({ rootDirectory: "apps/web", packageManager: "pnpm" }));
    expect(df).toContain(
      'ENV PATH="/workspace/apps/web/node_modules/.bin:/workspace/node_modules/.bin:$PATH"',
    );
  });

  it("covers the workspace-prepare RUN, which is its own layer an inline export could not reach", () => {
    const df = generateDockerfile(
      bunNext({
        rootDirectory: "apps/web",
        packageManager: "pnpm",
        workspacePrepareCommand: "pnpm install && pnpm prisma generate",
      }),
    );
    const lines = df.split("\n");
    expect(lines.findIndex((l) => l.startsWith("ENV PATH="))).toBeLessThan(
      lines.findIndex((l) => l.includes("prisma generate")),
    );
  });

  it("re-declares PATH in a multi-stage runtime, where the copy retargets to /app", () => {
    const df = generateDockerfile(bunNext({ buildImage: "node:22", runtimeImage: "node:22-slim" }));
    const envs = df.split("\n").filter((l) => l.startsWith("ENV PATH="));
    // ENV does not cross a FROM — the builder and the runtime each need their own.
    expect(envs).toEqual([
      'ENV PATH="/workspace/node_modules/.bin:$PATH"',
      'ENV PATH="/app/node_modules/.bin:$PATH"',
    ]);
    expect(df.indexOf('ENV PATH="/app/node_modules/.bin:$PATH"')).toBeLessThan(df.indexOf("CMD "));
  });

  it("puts the bin dir on PATH for a static build too (`vite build` is equally bare)", () => {
    const df = generateDockerfile(
      config({
        isStatic: true,
        packageManager: "npm",
        installCommand: "npm ci",
        buildCommand: "vite build",
        outputDirectory: "dist",
        stack: "vite",
      }),
    );
    expect(df).toContain('ENV PATH="/workspace/node_modules/.bin:$PATH"');
    // nginx serves files and runs no project binary, so its stage gains nothing.
    expect(df.split("\n").filter((l) => l.startsWith("ENV PATH="))).toHaveLength(1);
  });

  it("adds nothing for a non-node package manager — Go/Python have no node_modules", () => {
    for (const packageManager of ["pip", "go", "cargo", "composer"]) {
      const df = generateDockerfile(
        config({
          packageManager,
          buildImage: "python:3.12-slim",
          runtimeImage: "python:3.12-slim",
          installCommand: "pip install -r requirements.txt",
          startCommand: "uvicorn main:app",
        }),
      );
      expect(df, packageManager).not.toContain("node_modules/.bin");
      expect(df, packageManager).not.toContain("ENV PATH=");
    }
  });

  it("keeps install and build in one RUN layer — the PATH is an ENV, not a step", () => {
    const df = generateDockerfile(bunNext());
    const runLines = df.split("\n").filter((l) => l.startsWith("RUN ") && !l.includes(".env.example") && !l.includes("eval(Buffer.from"));
    expect(runLines).toHaveLength(1);
    expect(runLines[0]).toContain("bun install");
    expect(runLines[0]).toContain("next build");
    expect(runLines[0]).not.toContain("export PATH");
  });
});

// The way the fix above can silently undo itself. The mounted environment is
// sourced inside RUN, after the stage-level `ENV PATH`, so
// a project env var named PATH is the last writer and wins. And a PATH copied out
// of another platform's dashboard is an absolute literal, not `$PATH:extra` — so
// it deletes node_modules/.bin from the lookup path and every dependency binary is
// back at exit 127, this time with a green `docker build` right up to the failing
// step. The image already knows its own PATH; a build step has no business
// restating it, so PATH joins FORCE_COLOR/TERM in the exclusion set.
describe("generateDockerfile — a project env var named PATH cannot unset the bin dir (#623)", () => {
  // Same fixture as the sibling block above; kept local so neither can be
  // retuned for the other's cases.
  const nextApp = (over: Partial<BuildConfig> = {}) =>
    config({
      buildImage: "oven/bun:latest",
      runtimeImage: "oven/bun:latest",
      packageManager: "bun",
      installCommand: "bun install",
      buildCommand: "next build",
      startCommand: "next start",
      stack: "nextjs",
      ...over,
    });

  /**
   * The inline `export …` segments the recipe put on its RUN lines, split on the
   * same ` && ` the generator joins with. Asserting on these rather than on the
   * whole Dockerfile keeps the stage-level `ENV PATH` (which we WANT) out of the
   * way of the inline export (which we don't).
   */
  function inlineExports(df: string): string[] {
    return df
      .split("\n")
      .filter((line) => line.startsWith("RUN "))
      .flatMap((line) => line.slice("RUN ".length).split(" && "))
      .filter((step) => step.startsWith("export ") && !step.startsWith("export COREPACK_"));
  }

  function envPathLines(df: string): string[] {
    return df.split("\n").filter((line) => line.startsWith("ENV PATH="));
  }

  const HOSTILE_ENV: Record<string, string> = {
    FORCE_COLOR: "1",
    TERM: "xterm-256color",
    API_URL: "https://api.example.com",
    // Declared AFTER an ordinary var on purpose. Object.entries keeps insertion
    // order, so without the exclusion this lands mid-list as
    // `export API_URL='…' PATH='…' NO_COLOR='1'` — which a "the prefix does not
    // START with export PATH" check would sail straight past.
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/bin",
  };

  /** The mounted environment preserves ordinary values and excludes host PATH. */
  const EXPECTED_EXPORT = "export API_URL='https://api.example.com'\nexport NO_COLOR='1'\n";

  it("exports the project's other vars but never its PATH (JS recipe)", () => {
    const df = generateDockerfile(nextApp({ envVars: HOSTILE_ENV }));
    const exports = inlineExports(df);
    expect(exports).toEqual([]);
    expect(df).toContain(BUILD_ENV_SOURCE);
    expect([...dockerBuildSecrets(nextApp({ envVars: HOSTILE_ENV })).values()]).toEqual([EXPECTED_EXPORT]);
  });

  it("never lets the project's PATH value into the recipe at all", () => {
    const df = generateDockerfile(nextApp({ envVars: HOSTILE_ENV }));
    expect(df).not.toContain("/usr/local/sbin");
  });

  it("still emits the stage-level ENV PATH — identical to a project that set no PATH", () => {
    const hostile = generateDockerfile(nextApp({ envVars: HOSTILE_ENV }));
    const clean = generateDockerfile(nextApp({ envVars: {} }));
    expect(envPathLines(hostile)).toEqual(['ENV PATH="/workspace/node_modules/.bin:$PATH"']);
    // The exclusion is a filter on the inline prefix only; the ENV the fix added
    // must be byte-identical either way, on the runtime stage too.
    expect(envPathLines(hostile)).toEqual(envPathLines(clean));
    const multi = nextApp({ buildImage: "node:22", runtimeImage: "node:22-slim" });
    expect(envPathLines(generateDockerfile({ ...multi, envVars: HOSTILE_ENV }))).toEqual(
      envPathLines(generateDockerfile(multi)),
    );
  });

  it("covers the workspace-prepare layer, which carries its own copy of the prefix", () => {
    const df = generateDockerfile(
      nextApp({
        envVars: HOSTILE_ENV,
        rootDirectory: "apps/web",
        packageManager: "pnpm",
        workspacePrepareCommand: "pnpm install && pnpm prisma generate",
      }),
    );
    const prepare = df.split("\n").find((line) => line.includes("prisma generate"));
    expect(prepare).toBeDefined();
    expect(prepare).toContain(BUILD_ENV_SOURCE);
    expect(prepare).not.toContain("PATH=");
    expect(inlineExports(df)).toEqual([]);
  });

  it("covers the static recipe, which shares the environment mount", () => {
    const df = generateDockerfile(
      config({
        isStatic: true,
        packageManager: "npm",
        installCommand: "npm ci",
        buildCommand: "vite build",
        outputDirectory: "dist",
        stack: "vite",
        envVars: HOSTILE_ENV,
      }),
    );
    expect(df).toContain('ENV PATH="/workspace/node_modules/.bin:$PATH"');
    const exports = inlineExports(df);
    expect(exports).toEqual([]);
    expect(df).toContain(BUILD_ENV_SOURCE);
    expect([...dockerBuildSecrets(nextApp({ envVars: HOSTILE_ENV })).values()]).toEqual([EXPECTED_EXPORT]);
  });

  it("covers the PHP asset stage — a Node stage inside a composer project", () => {
    const df = generateDockerfile(
      phpConfig({ buildCommand: "npm run build", envVars: HOSTILE_ENV }),
    );
    // The asset stage's own ENV survives; the composer stage has none to lose.
    expect(df).toContain('ENV PATH="/workspace/node_modules/.bin:$PATH"');
    const exports = inlineExports(df);
    // Both the composer install line and the asset build line carry a prefix.
    expect(exports).toEqual([]);
    expect(df.split(BUILD_ENV_SOURCE).length).toBeGreaterThan(2);
    expect(df).not.toContain("/usr/local/sbin");
  });

  it("drops the exact key only — a var whose name merely contains PATH still ships", () => {
    // Also the reason the assertions above are equalities and not
    // `not.toContain("export PATH")`: `export PATH_PREFIX=…` matches that string.
    const df = generateDockerfile(
      nextApp({
        envVars: { PATH: "/usr/local/sbin", PATH_PREFIX: "/base", NEXT_PUBLIC_PATH: "/p" },
      }),
    );
    const exports = inlineExports(df);
    expect(exports).toEqual([]);
    expect([...dockerBuildSecrets(nextApp({ envVars: { PATH: "/bad", PATH_PREFIX: "/base", NEXT_PUBLIC_PATH: "/p" } })).values()]).toEqual(["export PATH_PREFIX='/base'\nexport NEXT_PUBLIC_PATH='/p'\nexport NO_COLOR='1'\n"]);
  });
});

describe("stack-selected recipes and custom runtime bases", () => {
  it("uses the PHP recipe for a renamed custom image and validates its actual capabilities", () => {
    const df = generateDockerfile(
      phpConfig({
        runtimeVersion: "8.3",
        buildImage: "php:8.3-cli-bookworm",
        runtimeImage: "custom/runtime:83",
        runtimeImageOverride: true,
      }),
    );
    expect(df).toContain("FROM custom/runtime:83 AS runtime");
    expect(df).toContain("command -v frankenphp");
    expect(df).toContain("check-platform-reqs");
    expect(df.match(/RUN php -r/g)).toHaveLength(2);
  });
  it("does not select a PHP recipe because a Node image contains that name", () => {
    const df = generateDockerfile(
      config({ runtimeImage: "custom/frankenphp-tools:node", runtimeImageOverride: true }),
    );
    expect(df).not.toContain("composer:2");
    expect(df).toContain("process.versions.modules");
    expect(df).toContain("runtime image is incompatible");
  });
  it("uses Ruby instructions for a custom image and checks the copied gems' runtime ABI", () => {
    const df = generateDockerfile(
      config({
        stack: "rails",
        packageManager: "bundler",
        runtimeImage: "custom/rails:latest",
        buildImage: "ruby:3.3-slim",
        runtimeImageOverride: true,
      }),
    );
    expect(df).toContain("BUNDLE_PATH=/usr/local/bundle");
    expect(df).toContain("RUBY_VERSION");
    expect(df).toContain("COPY --from=builder /usr/local/bundle");
  });
  it("checks an explicit same-image override without leaving metadata in the application", () => {
    const df = generateDockerfile(config({ runtimeImageOverride: true }));
    expect(df).toContain("AS builder");
    expect(df).toContain("AS runtime");
    expect(df).toContain("rm /tmp/openship-runtime.requirements");
  });
  it("refuses custom runtime settings for a Dockerfile or static extraction", () => {
    expect(() =>
      generateDockerfile(config({ runtimeImageOverride: true, dockerfilePath: "Dockerfile" })),
    ).toThrow(/your own Dockerfile/);
    expect(() =>
      generateDockerfile(config({ runtimeImageOverride: true, isStatic: true })),
    ).toThrow(/static sites/);
  });
});

describe("installing tools in generated runtime images", () => {
  const command = "printf '%s\\n' 'COPY . /workspace'\nprintf 'done'";
  const instruction = `RUN ${JSON.stringify(["/bin/sh", "-c", command])}`;
  it.each([
    ["PHP", phpConfig(), "www-data"],
    ["Ruby", config({ stack: "rails", packageManager: "bundler", buildImage: "ruby:3.3", runtimeImage: "ruby:3.3-slim" }), "rails"],
    ["generic multi-stage", config({ runtimeImage: "node:22-alpine" }), undefined],
    ["generic single-stage", config({}), undefined],
  ] as const)("bakes one isolated command into the %s runtime before copying sources", (_name, base, user) => {
    const generated = generateDockerfile({ ...base, runtimeInstallCommand: command, envVars: { TEST_VALUE: "private" } });
    const stages = generated.split(/^FROM /m).slice(1);
    const final = stages.at(-1)!;
    expect(generated.split("\n").filter(line => line === instruction)).toHaveLength(1);
    expect(final).toContain(instruction);
    expect(final.indexOf(instruction)).toBeLessThan(final.search(/^COPY .*\/workspace(?: |$)/m));
    if (user) expect(final.indexOf(`USER ${user}`)).toBeGreaterThan(final.indexOf(instruction));
    expect(generateDockerfile({ ...base, runtimeInstallCommand: "  " })).toBe(generateDockerfile(base));
  });
});

describe("generateDockerfile: workspace install does not move the build", () => {
  function generatedStepsBody(df: string): string {
    const run = df
      .split("\n")
      .find((line) => line.startsWith("RUN ") && line.includes("step=install") && line.includes("step=build"));
    expect(run).toBeDefined();
    return run!.replace(/^RUN /, "").replace(/^--mount=type=secret,\S+ /, "");
  }

  function runGeneratedSteps(opts: {
    installCommand: string;
    buildCommand: string;
    rootDirectory?: string;
    isStatic?: boolean;
    stack?: string;
  }): { status: number | null; output: string; log: string[]; root: string; app: string } {
    const dir = mkdtempSync(join(tmpdir(), "openship-ws-build-"));
    const root = realpathSync(dir);
    const app = join(root, "apps/web");
    mkdirSync(app, { recursive: true });
    const bin = join(root, "bin");
    mkdirSync(bin);
    const logFile = join(root, "pm.log");
    writeFileSync(
      join(bin, "pnpm"),
      `#!/bin/sh\nprintf 'cwd=%s args=%s secret=%s\\n' "$(pwd -P)" "$*" "\${OPENSHIP_TEST_SECRET-}" >> "${logFile}"\n`,
      { mode: 0o755 },
    );
    try {
      const cfg = config({
        stack: opts.stack ?? "nextjs",
        isStatic: opts.isStatic,
        rootDirectory: opts.rootDirectory,
        installCommand: opts.installCommand,
        buildCommand: opts.buildCommand,
        envVars: { OPENSHIP_TEST_SECRET: "from-secret" },
      });
      const secretFile = join(root, "build-env");
      writeFileSync(secretFile, [...dockerBuildSecrets(cfg).values()][0]!);
      const body = generatedStepsBody(generateDockerfile(cfg)).replaceAll(
        "/run/secrets/openship-build-env",
        secretFile,
      );
      const result = spawnSync("/bin/sh", ["-c", body], {
        cwd: opts.rootDirectory ? app : root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      });
      const log = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        log,
        root,
        app: realpathSync(app),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("runs a workspace app build in the app directory after installing from the repo root", () => {
    const result = runGeneratedSteps({
      rootDirectory: "apps/web",
      installCommand: "cd ../.. && pnpm install",
      buildCommand: "pnpm build",
    });
    expect(result.status, result.output).toBe(0);
    expect(result.log).toEqual([
      `cwd=${result.root} args=install secret=from-secret`,
      `cwd=${result.app} args=build secret=from-secret`,
    ]);
  });

  it("keeps a static workspace app build in the app directory", () => {
    const result = runGeneratedSteps({
      stack: "vite",
      isStatic: true,
      rootDirectory: "apps/web",
      installCommand: "cd ../.. && pnpm install",
      buildCommand: "pnpm build",
    });
    expect(result.status, result.output).toBe(0);
    expect(result.log.at(-1)).toBe(`cwd=${result.app} args=build secret=from-secret`);
  });

  it("keeps variables exported by install available to the build", () => {
    const result = runGeneratedSteps({
      rootDirectory: "apps/web",
      installCommand: "cd ../.. && export TOOL_MODE=from-install && pnpm install",
      buildCommand: 'pnpm build "$TOOL_MODE"',
    });
    expect(result.status, result.output).toBe(0);
    expect(result.log.at(-1)).toBe(`cwd=${result.app} args=build from-install secret=from-secret`);
  });

  it("still builds in the project directory when install does not change directory", () => {
    const result = runGeneratedSteps({
      installCommand: "pnpm install",
      buildCommand: "pnpm build",
    });
    expect(result.status, result.output).toBe(0);
    expect(result.log).toEqual([
      `cwd=${result.root} args=install secret=from-secret`,
      `cwd=${result.root} args=build secret=from-secret`,
    ]);
  });
});
