/**
 * Prepare service - resolves project info from a source (GitHub or local path).
 *
 * Pure introspection: reads files, detects stack, returns a unified shape.
 * No database writes, no deployment logic.
 */

import { mapConcurrent, assertRuntimeVersionTarget, normalizeRuntimeImageOverride, runtimeProjectUpdate, resolveRuntimeImages, ValidationError } from "@repo/core";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { gitRepository } from "../git/provider";
import type { GitReadOptions, GitRepositoryRef } from "../git/types";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { MANIFEST_FILES, type RepoFile, type StackResult } from "../../lib/stack-detector";
import {
  blockingComposeFields,
  composeEnvFilePaths,
  describeBlockingComposeFields,
  parseComposeEnvFile,
  parseComposeFile,
  type ComposeMissingVariable,
  type ComposeService,
  type ComposeUnsupportedField,
} from "../../lib/compose-parser";
import { maskEnv, publicScanService } from "../../lib/secret-env";
import type { SourceScanOptions } from "@repo/contracts";
import {
  applyWorkspaceContext,
  buildProjectRootSnapshot,
  discoverMonorepoApps,
  discoverProjectRootHints,
  normalizeProjectRootDirectory,
  selectPreferredProjectRoot,
  type MonorepoApp,
  type MonorepoWorkspace,
  type ProjectRootSnapshot,
  type ProjectRootSnapshotInput,
  type RepoTreeEntry,
} from "../../lib/project-root-detector";
import {
  parseDeploymentMetadata,
  vercelCompatibilityWarnings,
  parseOpenshipConfig,
  METADATA_FILES,
  type ProjectType,
  type RoutingConfig,
  type OpenshipConfig,
  type OpenshipDomain,
  type OpenshipEnv,
  type OpenshipService,
  type OpenshipResources,
  type OpenshipReadiness,
  type OpenshipMonorepoApp,
  type StackRole,
  type StackDefinition,
  type ComposeAdvanced,
  type WorkloadType,
  resolveTierResources,
  STACKS,
  resolveStackRoles,
  runtimeRoleDefinition,
  collectDependencies,
} from "@repo/core";
import { env } from "../../config/index";
import { createGitReader, type ProjectReader } from "./project-reader";
import { ComposeConfigurationError } from "./compose-configuration-error";

const PREPARE_FILE_CONTENTS = [
  ...MANIFEST_FILES,
  // Platform-config files (vercel.json / render.yaml / railway.{toml,json}) come
  // from the metadata parser registry, so adding a parser reads its file here too.
  ...METADATA_FILES,
  "pnpm-workspace.yaml",
  "turbo.json",
  "nx.json",
  "rush.json",
] as const;
const COMPOSE_FILES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
] as const;

export type Source =
  | (({ source: "github" } | { source: "git"; provider: string }) & {
      serverId?: string;
      owner: string;
      repo: string;
      branch?: string;
      /** Request-scoped context — required for remote sources so
       *  getRepository can resolve org-scoped install + cache keys.
       *  Optional in the type for back-compat with old callers; the
       *  provider resolver throws when it's missing. */
      ctx?: RequestContext;
      /** See {@link ResolveOptions.composePath}. */
      composePath?: string;
      /** See {@link ResolveOptions.rootDirectory}. */
      rootDirectory?: string;
      /** See {@link ResolveOptions.env}. */
      env?: Record<string, string>;
      /** See {@link ResolveOptions.expectCompose}. */
      expectCompose?: boolean;
    })
  | {
      source: "local";
      path: string;
      composePath?: string;
      rootDirectory?: string;
      /** See {@link ResolveOptions.env}. */
      env?: Record<string, string>;
      /** See {@link ResolveOptions.expectCompose}. */
      expectCompose?: boolean;
    };

export interface ResolveOptions extends GitReadOptions {
  /**
   * Where the compose file lives when it is NOT at the auto-detected project
   * root — either the file itself (`"deploy/stack.yml"`, which also covers
   * non-standard filenames) or the directory holding it
   * (`"deploy/docker-compose"`).
   *
   * Declaring this is an instruction, not a hint: root selection and monorepo
   * discovery are skipped, the project is a compose/services deploy, and a path
   * with no compose file is an error rather than a silent fall-back to a
   * buildpack build (the confusing behaviour this option exists to replace).
   */
  composePath?: string;
  /**
   * The project's own directory, for a project already deployed from a subpath.
   * Pins the scan there instead of re-detecting a root. Its `openship.json`
   * takes precedence; when absent, the repository-root manifest still applies.
   */
  rootDirectory?: string;
  /**
   * Env the caller already holds for this deploy (the values configured on the
   * project / entered in the wizard). Compose interpolation resolves against
   * these on top of the repo `.env`, so a file declaring `${VAR:?...}` scans
   * cleanly once the user has supplied VAR — without it the scan reports the
   * file as unparseable even though the deploy would have succeeded (#383).
   */
  env?: Record<string, string>;
  /**
   * The project already deploys Compose services (a services project, or one
   * with imported Compose rows). The Compose file found at the root is parsed
   * even when stack detection picks another stack, so a root that also holds a
   * Vite config and a Dockerfile cannot drop those services (#1020). Native
   * openship.json services retain priority over inferred Compose. Root selection
   * is unchanged, and an app scan still leaves local-dev Compose alone (#959).
   */
  expectCompose?: boolean;
}

/** Thrown when a declared `composePath` has no compose file behind it. */
class ComposePathNotFoundError extends ComposeConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = "ComposePathNotFoundError";
  }
}

/** Where a declared compose path points, before we've looked at the tree. */
interface DeclaredComposeTarget {
  /** Directory to snapshot, repo-relative ("" = the repo root). */
  directory: string;
  /** Filenames to accept in it, in priority order — exactly one for a file path. */
  candidates: string[];
}

/**
 * Split a declared compose path into "which directory" and "which filenames".
 * Pure — the caller does the single directory listing.
 *
 * File-vs-directory is decided by the YAML extension, NOT by the standard
 * compose filenames: matching only `docker-compose.yml`/`compose.yml` would treat
 * `deploy/stack.yml` as a directory of that name, losing the non-standard
 * filename support that is half the point of accepting a file path.
 */
function parseDeclaredComposePath(composePath: string): DeclaredComposeTarget {
  const normalized = normalizeProjectRootDirectory(composePath);
  const segments = normalized ? normalized.split("/") : [];

  // `..` can't be resolved against a repo we only have a listing for, and would
  // escape the checkout.
  if (segments.some((segment) => segment === "..")) {
    throw new ComposePathNotFoundError(
      `Compose path "${composePath}" must be inside the repository (no "..").`,
    );
  }

  const basename = segments.at(-1) ?? "";
  if (/\.ya?ml$/i.test(basename)) {
    return { directory: segments.slice(0, -1).join("/"), candidates: [basename] };
  }
  return { directory: normalized, candidates: [...COMPOSE_FILES] };
}

/** Pick the declared compose file out of its directory's listing, or explain why not. */
function pickDeclaredComposeFile(
  files: RepoFile[],
  target: DeclaredComposeTarget,
  composePath: string,
): string {
  const where = target.directory || ".";
  if (files.length === 0) {
    throw new ComposePathNotFoundError(
      `Compose path "${composePath}" was not found in the repository — "${where}" is empty or does not exist.`,
    );
  }

  const [match] = presentComposeFiles(files, target.candidates);
  if (!match) {
    throw new ComposePathNotFoundError(
      `No compose file found at "${composePath}" — looked for ${target.candidates.join(", ")} in "${where}".`,
    );
  }

  return match;
}

export interface ProjectInfo {
  repository: {
    name: string;
    full_name: string;
    owner: { login: string };
    private: boolean;
    default_branch: string;
    selected_branch?: string;
    clone_url?: string;
    html_url?: string;
    branches?: { name: string }[];
    branches_has_more?: boolean;
  };
  stack: StackResult["stack"];
  projectType: ProjectType;
  category: string;
  packageManager: string;
  buildCommand: string;
  installCommand: string;
  startCommand: string;
  buildImage: string;
  runtimeVersion?: string;
  runtimeImage?: string;
  outputDirectory: string;
  rootDirectory: string;
  /**
   * The compose path this resolution actually used, echoed back so the wizard can
   * show it and persist it — including when it came from `openship.json` rather
   * than the request. Absent when the root was detected the usual way.
   */
  composePath?: string;
  productionPaths: string[];
  /** Declared persistent mounts. Undefined = the project inherits the stack's
   *  `persistentPaths`; `[]` = the user opted out. */
  volumes?: string[];
  port: number;
  services?: ComposeService[];
  /** Compose variables the file marks mandatory that no `.env`/caller value
   *  satisfied — the wizard's list to prompt for. Absent when there are none. */
  missingRequiredEnv?: ComposeMissingVariable[];
  /** Compose keys the file declares that Openship doesn't model — shown so the
   *  user knows what won't carry over. Blocking ones never reach here: they
   *  refuse the scan instead. Absent when there are none. */
  unsupportedCompose?: ComposeUnsupportedField[];
  monorepoApps?: MonorepoApp[];
  monorepoWorkspace?: MonorepoWorkspace;
  rootEnv?: Record<string, string>;
  /**
   * Server-only copy of the environment explicitly declared in openship.json.
   * `rootEnv` also contains compose-adjacent `.env` values, so keeping this
   * provenance is what lets deploy auto-apply only the intentional config layer.
   * API response mappers expose names, never these values.
   */
  openshipEnv?: OpenshipEnv;
  /** Routing config parsed from the selected `vercel.json`/`openship.json`
   *  (rewrites/redirects/headers/cleanUrls/trailingSlash). Persisted on the
   *  project + compiled to OpenResty at deploy. */
  routing?: RoutingConfig;
  // ── Declared overlay (`openship.json`) ──────────────────────────────────
  // Fields the heuristic detector doesn't produce, declared by the user and
  // authoritative when present. Build-shaping fields (framework/commands/
  // output/routing) fold in through the metadata parser and appear above.
  /** How the app is served: "host"/"static"/"standalone" (seeds hasServer). */
  productionMode?: "host" | "static" | "standalone";
  /** The runtime workload (web | worker | static) declared via openship.json's
   *  `workload`. Authoritative over `productionMode` when both are present — it's
   *  the only way to declare a `worker`, which no legacy field can express (#538). */
  workloadType?: WorkloadType;
  /** Bare-metal vs Docker runtime, declared intent (git apps pick at deploy). */
  runtimeMode?: "bare" | "docker";
  /** Declared public endpoints (from `domains`), normalized to the create shape. */
  publicEndpoints?: DeclaredPublicEndpoint[];
  /** Declared resource sizing (cloud tier or explicit cpu/mem/disk). */
  resources?: OpenshipResources;
  /**
   * Declared deploy-time readiness gate. SEEDS the wizard's Health section only —
   * absent here means the wizard shows it off (the default), which is also what
   * the pipeline does when the project has no `readiness`.
   */
  readiness?: OpenshipReadiness;
  /**
   * Declared release commands — run once per deploy between build and cutover.
   * Absent means no release phase, which is the default for every project.
   */
  releaseCommands?: string[];
  /**
   * Declared runtime roles (queue workers, a scheduler) that run from the same
   * image as the web app. Absent means web only; a declared `[]` means
   * explicitly no roles, which is why the overlay tests for presence.
   */
  roles?: StackRole[];
  /** Matching framework suggestions. Enabling a role always requires an explicit selection. */
  rolePresets?: StackRole[];
  /**
   * What the selected `openship.json` parse REFUSED, when it refused anything (#641).
   * Advisory only: an invalid config has never failed a scan or a deploy, it just
   * silently didn't apply — which IS the bug. Absent when the repo has no file or
   * it parsed clean, so an unaffected repo's payload is unchanged.
   */
  configDiagnostics?: OpenshipConfigDiagnostics;
}

/** Trusted source values used by the deployment lifecycle. This shape is
 * deliberately server-only: response mappers expose masked values and keys. */
export type ProjectSourceEnv = Pick<ProjectInfo, "rootEnv" | "openshipEnv">;

/**
 * `errors` are fields the parse refused — or, for a syntax error / non-object
 * root, the whole file. `warnings` are keys it didn't recognize and skipped.
 * Two arrays rather than one list because they read differently: an unrecognized
 * key is usually a typo or a newer Openship's field, a refused one a wrong type.
 */
export interface OpenshipConfigDiagnostics {
  errors: string[];
  warnings: string[];
  /**
   * The file was refused ENTIRELY (bad JSON, or a root that isn't an object), so
   * nothing overlaid — as opposed to the usual case where the refused fields were
   * skipped and the rest applied. A flag rather than prose in `errors[0]` so the
   * two severities can be worded per locale instead of in English.
   */
  wholeFile?: true;
}

/** A `domains[]` entry normalized to the `CreateProjectBody.publicEndpoints` shape. */
export interface DeclaredPublicEndpoint {
  domain?: string;
  customDomain?: string;
  domainType: "free" | "custom";
  port?: number;
  targetPath?: string;
}

/**
 * Read routing from the selected configuration snapshot. Automatic detection
 * uses repository-root configuration; a pinned subfolder can own its manifest.
 * Returns the first source that declares routing.
 */
function extractRootRouting(fileContents: Record<string, string>): RoutingConfig | undefined {
  const lower: Record<string, string> = {};
  for (const [name, content] of Object.entries(fileContents)) lower[name.toLowerCase()] = content;
  for (const meta of parseDeploymentMetadata(lower)) {
    if (meta.routing) return meta.routing;
  }
  return undefined;
}

/** Per channel, so one malformed array can't turn a scan response into thousands
 *  of strings. */
const MAX_CONFIG_DIAGNOSTICS = 20;
/** The longest real message is the ~330-char `framework` enum dump; past that a
 *  message is a payload, not a diagnostic. */
const MAX_CONFIG_DIAGNOSTIC_CHARS = 240;

/**
 * Reported WITHOUT the engine's own message on purpose. Both V8 and JSC quote the
 * offending token back — JSC quotes it whole, unbounded — so forwarding it would
 * ship raw `openship.json` bytes, an `env` secret included, out through the
 * metadata-tier detect endpoint that exists to carry conclusions only (see
 * test/modules/deployments/detect-no-content-leak.test.ts). `openship config
 * validate` runs on the user's own machine and still prints the precise message.
 */
const OPENSHIP_JSON_UNPARSEABLE =
  "openship.json is not valid JSON — run `openship config validate` in the repo to see the " +
  "parse error.";

/**
 * These strings quote the repo's own key names back (`Unknown field "x"`,
 * `env.<KEY>: …`), and they now land in a server log line and a terminal — so an
 * untrusted repo could forge log entries with a newline, or repaint a CLI line
 * with `ESC[2K\r`. Strip C0/C1 and DEL, then bound the length, before anything
 * downstream can be fooled by them. Applied to EVERY channel, not just an
 * over-cap one, because the injection needs only a single message.
 */
function sanitizeDiagnostics(list: string[]): string[] {
  const clean = list.map((msg) => {
    // eslint-disable-next-line no-control-regex
    const flat = msg.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
    return flat.length > MAX_CONFIG_DIAGNOSTIC_CHARS
      ? `${flat.slice(0, MAX_CONFIG_DIAGNOSTIC_CHARS - 1)}…`
      : flat;
  });
  if (clean.length <= MAX_CONFIG_DIAGNOSTICS) return clean;
  return [
    ...clean.slice(0, MAX_CONFIG_DIAGNOSTICS),
    `…and ${clean.length - MAX_CONFIG_DIAGNOSTICS} more`,
  ];
}

interface ExtractedOpenshipConfig {
  config?: OpenshipConfig;
  diagnostics?: OpenshipConfigDiagnostics;
}

/**
 * Parse the selected `openship.json` (case-insensitive). The overlay stays
 * LENIENT — a refused field is skipped, an unparseable file applies nothing, and
 * neither ever fails the scan — but what was refused now comes BACK instead of
 * being dropped (#641), so "my config did nothing" is answerable. The
 * build-shaping subset still flows separately through the metadata parser fold.
 *
 * `JSON.parse` runs here rather than inside `parseOpenshipConfigJson` for two
 * reasons: the syntax-error message stays ours (see above), and a whole-file
 * failure becomes distinguishable from a field failure without matching a string.
 */
function extractOpenshipConfig(fileContents: Record<string, string>): ExtractedOpenshipConfig {
  const entry = Object.entries(fileContents).find(
    ([name]) => name.toLowerCase() === "openship.json",
  );
  if (!entry?.[1]) return {};

  let raw: unknown;
  try {
    raw = JSON.parse(entry[1]);
  } catch {
    return { diagnostics: { errors: [OPENSHIP_JSON_UNPARSEABLE], warnings: [], wholeFile: true } };
  }

  const { config, errors, warnings } = parseOpenshipConfig(raw);
  const runtimeErrors = errors.filter((error) => error.startsWith("runtimeVersion:") || error.startsWith("runtimeImage:"));
  if (runtimeErrors.length) throw new ValidationError(runtimeErrors.join(" · "));
  // Only a non-object root nulls the config — every field-level failure still
  // yields a partial config that overlays. So `!config` is the whole-file case,
  // and the flag says so without the message having to.
  if (!config) {
    return { diagnostics: { errors: sanitizeDiagnostics(errors), warnings: [], wholeFile: true } };
  }
  if (errors.length === 0 && warnings.length === 0) return { config };
  return {
    config,
    diagnostics: {
      errors: sanitizeDiagnostics(errors),
      warnings: sanitizeDiagnostics(warnings),
    },
  };
}

/**
 * Normalize declared `domains[]` to the `CreateProjectBody.publicEndpoints`
 * shape. A hostname with a dot is a custom domain (goes in `customDomain`); a
 * bare label is a free subdomain (goes in `domain`). Honors an explicit `type`.
 */
function domainsToPublicEndpoints(domains: OpenshipDomain[]): DeclaredPublicEndpoint[] {
  return domains.map((d) => {
    const isCustom = d.type ? d.type === "custom" : d.domain.includes(".");
    return {
      ...(isCustom ? { customDomain: d.domain } : { domain: d.domain }),
      domainType: isCustom ? ("custom" as const) : ("free" as const),
      ...(d.port !== undefined && { port: d.port }),
      ...(d.targetPath !== undefined && { targetPath: d.targetPath }),
    };
  });
}

/**
 * Flatten declared env to the plain `Record<string,string>` used by Compose
 * interpolation and the masked `rootEnv` preview. Secret provenance remains in
 * the server-only `openshipEnv` copy and is restored before values are encrypted
 * into project rows and deployment snapshots.
 */
function envMapToRecord(envMap: OpenshipEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(envMap)) out[k] = typeof v === "string" ? v : v.value;
  return out;
}

/** Split a declared hostname into the (customDomain|domain, domainType) pair. */
function splitDomain(host: string): {
  domain?: string;
  customDomain?: string;
  domainType: "free" | "custom";
} {
  return host.includes(".")
    ? { customDomain: host, domainType: "custom" }
    : { domain: host, domainType: "free" };
}

/**
 * A declared `resources` block → the `advanced.resources` shape service rows
 * store. A `tier` resolves through the shared table; explicit cpu/memory win.
 * Returns undefined when nothing was declared (inherit the project).
 */
function toAdvancedResources(
  r: OpenshipResources | undefined,
): { cpuCores?: number; memoryMb?: number; swapDisabled?: boolean } | undefined {
  if (!r) return undefined;
  const base = r.tier ? resolveTierResources(r.tier) : undefined;
  const cpuCores = r.cpuCores ?? base?.cpuCores;
  const memoryMb = r.memoryMb ?? base?.memoryMb;
  const swapDisabled = r.swapDisabled;
  if (cpuCores === undefined && memoryMb === undefined && swapDisabled === undefined) {
    return undefined;
  }
  return {
    ...(cpuCores !== undefined && { cpuCores }),
    ...(memoryMb !== undefined && { memoryMb }),
    ...(swapDisabled !== undefined && { swapDisabled }),
  };
}

/**
 * Map declared `services[]` to the compose-service rows the deploy pipeline
 * persists. A declared service is a full compose definition, so this replaces
 * detection (the project becomes a `services` project). Healthcheck and
 * per-service resources map into the `advanced` JSONB blob, mirroring the
 * compose parser.
 */
function openshipServicesToCompose(services: OpenshipService[]): ComposeService[] {
  return services.map((s) => {
    const domain = s.domain ? splitDomain(s.domain) : undefined;
    return {
      name: s.name,
      ...(s.image && { image: s.image }),
      ...(s.build && { build: s.build }),
      ...(s.dockerfile && { dockerfile: s.dockerfile }),
      ...(s.buildArgs && { buildArgs: { ...s.buildArgs } }),
      ports: s.ports ?? [],
      dependsOn: s.dependsOn ?? [],
      environment: s.env ? envMapToRecord(s.env) : {},
      volumes: s.volumes ?? [],
      ...(s.command && { command: s.command }),
      ...(s.restart && { restart: s.restart }),
      ...(() => {
        // One `advanced` blob, built additively — a per-service `resources`
        // declaration must not be dropped just because healthcheck is absent
        // (and vice versa).
        const advanced: ComposeAdvanced = {};
        if (s.healthcheck) advanced.healthcheck = s.healthcheck;
        if (s.readiness) advanced.readiness = s.readiness;
        const res = toAdvancedResources(s.resources);
        if (res) advanced.resources = res;
        return Object.keys(advanced).length > 0 ? { advanced } : {};
      })(),
      ...(s.exposed !== undefined && { exposed: s.exposed }),
      ...(s.exposedPort && { exposedPort: s.exposedPort }),
      ...(domain ?? {}),
    };
  });
}

/**
 * Merge declared monorepo app OVERRIDES onto the detector's discovered sub-apps,
 * matched by normalized `rootDirectory`. Only fields the user set override the
 * detected value; unmatched declarations are reported by the overlay below.
 */
function mergeMonorepoApps(
  detected: MonorepoApp[],
  declared: OpenshipMonorepoApp[],
): MonorepoApp[] {
  const byRoot = new Map(declared.map((d) => [normalizeProjectRootDirectory(d.rootDirectory), d]));
  return detected
    .filter((app) => byRoot.get(normalizeProjectRootDirectory(app.rootDirectory))?.enabled !== false)
    .map((app) => {
      const d = byRoot.get(normalizeProjectRootDirectory(app.rootDirectory));
      if (!d) return app;
      return {
        ...app,
        ...(d.framework && { stack: d.framework }),
        ...(d.packageManager && { packageManager: d.packageManager }),
        ...(d.installCommand && { installCommand: d.installCommand }),
        ...(d.buildCommand && { buildCommand: d.buildCommand }),
        ...(d.startCommand && { startCommand: d.startCommand }),
        ...(d.outputDirectory && { outputDirectory: d.outputDirectory }),
        ...(d.buildImage && { buildImage: d.buildImage }),
        ...(d.port !== undefined && { port: d.port }),
      };
    });
}

/**
 * Overlay the selected `openship.json` onto detected ProjectInfo. Only the fields
 * the metadata parser can't carry (runtime/port/productionMode/sleepMode/domains/
 * env) are applied here; each present field wins over detection, absent fields
 * keep the detected value. Mutates + returns `info` for call-site brevity.
 */
function applyOpenshipOverlay(info: ProjectInfo, config: OpenshipConfig | undefined): ProjectInfo {
  if (!config) return info;
  if (config.packageManager) info.packageManager = config.packageManager;
  if (config.rootDirectory) info.rootDirectory = config.rootDirectory;
  if (config.buildImage) info.buildImage = config.buildImage;
  if (config.runtimeImage !== undefined) {
    assertRuntimeVersionTarget({ runtimeImage: config.runtimeImage, framework: info.stack, projectType: info.projectType, runtimeMode: config.runtime, composePath: info.composePath, workloadType: config.workload });
    info.runtimeImage = normalizeRuntimeImageOverride(config.runtimeImage) ?? undefined;
    runtimeProjectUpdate({ framework: info.stack, buildImage: info.buildImage }, { runtimeImage: config.runtimeImage, runtimeVersion: config.runtimeVersion });
  }
  if (config.runtimeVersion !== undefined) {
    assertRuntimeVersionTarget({ runtimeVersion: config.runtimeVersion, framework: info.stack, projectType: info.projectType, runtimeMode: config.runtime, composePath: info.composePath, workloadType: config.workload });
    const runtime = resolveRuntimeImages(info.stack, config.runtimeVersion, config.buildImage, config.runtimeImage);
    info.runtimeVersion = runtime.runtimeVersion;
    info.buildImage = runtime.buildImage;
  }
  if (config.productionPaths) info.productionPaths = config.productionPaths;
  // Declared `[]` is meaningful (persistence off), so test for presence, not truth.
  if (config.volumes) info.volumes = config.volumes;
  if (config.port !== undefined) info.port = config.port;
  if (config.productionMode) info.productionMode = config.productionMode;
  // `workload` is the modern runtime axis and wins over `productionMode` (#538) —
  // the write path treats an explicit workloadType as authoritative and re-syncs
  // the legacy productionMode/hasServer from it.
  if (config.workload) info.workloadType = config.workload;
  if (config.runtime) info.runtimeMode = config.runtime;
  if (config.domains?.length) info.publicEndpoints = domainsToPublicEndpoints(config.domains);
  if (config.env && Object.keys(config.env).length > 0) {
    // Merge onto detected `.env` seed (declared wins per key) so declared env
    // flows through the existing rootEnv → wizard env-row seam.
    info.rootEnv = { ...(info.rootEnv ?? {}), ...envMapToRecord(config.env) };
    info.openshipEnv = config.env;
  }
  if (config.resources) info.resources = config.resources;
  if (config.readiness) info.readiness = config.readiness;
  // Declared `[]` is meaningful (release phase off), so test for presence.
  if (config.releaseCommands) info.releaseCommands = config.releaseCommands;
  // Same presence test: a declared `[]` opts out of the stack's role presets.
  if (config.roles) info.roles = config.roles;

  // Declared compose services replace detection: the project IS a services
  // project. runtimeMode="docker" then falls out of buildProductionProjectInput's
  // projectType pin, so no explicit runtime is needed here.
  if (config.services?.length) {
    info.services = openshipServicesToCompose(config.services);
    info.projectType = "services";
  }

  // Monorepo: overlay workspace + merge per-app build overrides onto the
  // detector's discovered sub-apps. Only meaningful once detection produced
  // sub-apps (declaring apps from scratch is out of scope — see mergeMonorepoApps).
  if (config.monorepo) {
    const warn = (message: string) => {
      info.configDiagnostics ??= { errors: [], warnings: [] };
      info.configDiagnostics.warnings.push(message);
    };
    const roots = new Set(
      (info.monorepoApps ?? []).map((app) => normalizeProjectRootDirectory(app.rootDirectory)),
    );
    config.monorepo.apps?.forEach((app, index) => {
      if (!roots.has(normalizeProjectRootDirectory(app.rootDirectory))) {
        // Indices only: paths/commands may contain credentials or log-control
        // characters. Use the existing public diagnostics channel.
        warn(
          `monorepo.apps[${index}]: rootDirectory did not match a detected workspace app; ignored. Entries override discovered apps; they do not declare new processes.`,
        );
      }
    });
    config.monorepo.exclude?.forEach((path, index) => {
      if (!roots.has(normalizeProjectRootDirectory(path))) {
        warn(
          `monorepo.exclude[${index}]: path did not match a detected workspace app; ignored.`,
        );
      }
    });
    if (config.monorepo.workspace && !info.monorepoWorkspace) {
      warn("monorepo.workspace: no workspace was detected; workspace overrides were ignored.");
    }
    if (config.monorepo.workspace && info.monorepoWorkspace) {
      info.monorepoWorkspace = {
        packageManager: config.monorepo.workspace.packageManager,
        prepareCommand:
          config.monorepo.workspace.prepareCommand ?? info.monorepoWorkspace.prepareCommand,
      };
    }
    if (config.monorepo.apps?.length && info.monorepoApps?.length) {
      info.monorepoApps = mergeMonorepoApps(info.monorepoApps, config.monorepo.apps);
    }
    if (config.monorepo.exclude?.length && info.monorepoApps?.length) {
      const excluded = new Set(config.monorepo.exclude.map(normalizeProjectRootDirectory));
      info.monorepoApps = info.monorepoApps.filter(
        (app) => !excluded.has(normalizeProjectRootDirectory(app.rootDirectory)),
      );
    }
  }
  return info;
}

/**
 * Shared scan projection. Callers authorize includeEnv before invoking it;
 * ordinary scans stay masked and parser provenance is never exposed.
 */
export function projectInfoToPublicResponse(
  result: ProjectInfo,
  { includeEnv = false }: SourceScanOptions = {},
): Omit<ProjectInfo, "openshipEnv"> & { openshipEnvKeys?: string[] } {
  const { openshipEnv, ...publicInfo } = result;
  return {
    ...publicInfo,
    ...(result.services && { services: result.services.map(service => publicScanService(service, includeEnv)) }),
    ...(result.rootEnv && { rootEnv: includeEnv ? { ...result.rootEnv } : maskEnv(result.rootEnv) }),
    ...(openshipEnv && { openshipEnvKeys: Object.keys(openshipEnv) }),
  };
}

/**
 * Shared public ProjectInfo → scan-response mapping. Used by BOTH the
 * local-folder and folder-upload endpoints so their payload shape cannot drift.
 * Callers add their own extra field (`path` / `sessionId`) alongside.
 */
export function projectInfoToScanResponse(result: ProjectInfo, options: SourceScanOptions = {}) {
  const publicInfo = projectInfoToPublicResponse(result, options);
  return {
    name: publicInfo.repository.name,
    stack: publicInfo.stack,
    projectType: publicInfo.projectType,
    category: publicInfo.category,
    packageManager: publicInfo.packageManager,
    installCommand: publicInfo.installCommand,
    buildCommand: publicInfo.buildCommand,
    startCommand: publicInfo.startCommand,
    buildImage: publicInfo.buildImage,
    ...(publicInfo.runtimeVersion && { runtimeVersion: publicInfo.runtimeVersion }),
    ...(publicInfo.runtimeImage && { runtimeImage: publicInfo.runtimeImage }),
    outputDirectory: publicInfo.outputDirectory,
    rootDirectory: publicInfo.rootDirectory,
    ...(publicInfo.composePath && { composePath: publicInfo.composePath }),
    productionPaths: publicInfo.productionPaths,
    port: publicInfo.port,
    // Authorized edit scans carry values once; ordinary scans remain masked.
    services: publicInfo.services ?? [],
    ...(publicInfo.missingRequiredEnv && { missingRequiredEnv: publicInfo.missingRequiredEnv }),
    ...(publicInfo.unsupportedCompose && { unsupportedCompose: publicInfo.unsupportedCompose }),
    // Declared-overlay fields (openship.json) — omitted from the response when
    // absent so a repo without the file yields the exact same payload as before.
    ...(publicInfo.productionMode && { productionMode: publicInfo.productionMode }),
    ...(publicInfo.workloadType && { workloadType: publicInfo.workloadType }),
    ...(publicInfo.volumes && { volumes: publicInfo.volumes }),
    ...(publicInfo.runtimeMode && { runtimeMode: publicInfo.runtimeMode }),
    ...(publicInfo.publicEndpoints && { publicEndpoints: publicInfo.publicEndpoints }),
    ...(publicInfo.resources && { resources: publicInfo.resources }),
    ...(publicInfo.readiness && { readiness: publicInfo.readiness }),
    ...(publicInfo.releaseCommands && { releaseCommands: publicInfo.releaseCommands }),
    // parseRoles rejects kind "web", which the wire contract's `kind` also excludes.
    ...(publicInfo.roles && {
      roles: publicInfo.roles as (StackRole & { kind: "worker" | "scheduler" })[],
    }),
    ...(publicInfo.rolePresets && {
      rolePresets: publicInfo.rolePresets as (StackRole & { kind: "worker" | "scheduler" })[],
    }),
    ...(publicInfo.configDiagnostics && { configDiagnostics: publicInfo.configDiagnostics }),
    ...(publicInfo.rootEnv &&
      Object.keys(publicInfo.rootEnv).length > 0 && {
        rootEnv: publicInfo.rootEnv,
      }),
    ...(publicInfo.openshipEnvKeys && { openshipEnvKeys: publicInfo.openshipEnvKeys }),
    ...(publicInfo.routing && { routing: publicInfo.routing }),
    ...(publicInfo.monorepoWorkspace && { monorepoWorkspace: publicInfo.monorepoWorkspace }),
    ...(publicInfo.monorepoApps && { monorepoApps: publicInfo.monorepoApps }),
  };
}

function joinProjectPath(rootDirectory: string, name: string): string {
  const normalizedRootDirectory = normalizeProjectRootDirectory(rootDirectory);
  return normalizedRootDirectory ? `${normalizedRootDirectory}/${name}` : name;
}

async function readProjectSnapshot(
  reader: ProjectReader,
  rootDirectory = "",
  source: ProjectRootSnapshotInput["source"] = "root",
): Promise<ProjectRootSnapshotInput> {
  const normalizedRootDirectory = normalizeProjectRootDirectory(rootDirectory);
  const files = await reader.listDirectory(normalizedRootDirectory);
  // Detectors can declare nested markers (for example bin/rails). Read their
  // names beside an existing root marker, without walking or exposing contents.
  // The same listing provides file gates for that stack's role suggestions.
  const names = new Set(files.map((file) => file.name.toLowerCase()));
  const nested = [
    ...new Set(
      Object.values(STACKS).flatMap((stack: StackDefinition) => {
        if (
          !stack.detection?.rootMarkers?.some(
            (marker) => !marker.includes("/") && names.has(marker.toLowerCase()),
          )
        )
          return [];
        return [
          ...stack.detection.rootMarkers,
          ...(stack.defaultRoles ?? []).flatMap((role) => [
            ...(role.when?.files ?? []),
            ...(role.unless?.files ?? []),
          ]),
        ].filter((name) => name.includes("/") && names.has(name.split("/")[0].toLowerCase()));
      }),
    ),
  ];
  const parents = [...new Set(nested.map((name) => name.slice(0, name.lastIndexOf("/"))))];
  const children = new Map(
    await Promise.all(
      parents.map(
        async (parent) =>
          [
            parent,
            await reader.listDirectory(joinProjectPath(normalizedRootDirectory, parent)),
          ] as const,
      ),
    ),
  );
  for (const name of nested) {
    const slash = name.lastIndexOf("/");
    if (
      children
        .get(name.slice(0, slash))
        ?.some((file) => file.name === name.slice(slash + 1) && file.type !== "dir")
    ) {
      files.push({ name, type: "file" });
    }
  }
  const packageJson = await reader.readJson(
    joinProjectPath(normalizedRootDirectory, "package.json"),
  );
  const fileContents: Record<string, string> = {};

  await Promise.all(
    files.filter((file) =>
      file.type === "file" &&
      PREPARE_FILE_CONTENTS.some((name) => file.name.toLowerCase() === name.toLowerCase()),
    ).map(async ({ name }) => {
      // Match known manifests case-insensitively, but read the actual path.
      // Linux and GitHub distinguish Dockerfile from dockerfile.
      const content = await reader.readText(joinProjectPath(normalizedRootDirectory, name));
      if (content) {
        fileContents[name] = content;
      }
    }),
  );

  // Workspace/project manifests with dynamic basenames - PREPARE_FILE_CONTENTS
  // is a static list, but .NET solution/project files are named per-repo (e.g.
  // `MedicaScopeLMS.sln`, `Api.csproj`) so the lowercase-equality match above
  // would miss them. Without the .sln body, `detectWorkspaces` can't discover
  // sub-projects; without each .csproj/.fsproj body, we can't tell a deployable
  // web/service project from a class library (see isDotnetLibraryOnly), so every
  // project in a solution wrongly becomes its own deployable app.
  await Promise.all(
    files
      .filter((file) => /\.(sln|csproj|fsproj)$/i.test(file.name))
      .map(async (file) => {
        const content = await reader.readText(joinProjectPath(normalizedRootDirectory, file.name));
        if (content) {
          fileContents[file.name] = content;
        }
      }),
  );

  return {
    rootDirectory: normalizedRootDirectory,
    files,
    packageJson,
    fileContents,
    source,
  };
}

async function loadCandidateSnapshot(
  reader: ProjectReader,
  rootDirectory: string,
  source: ProjectRootSnapshotInput["source"],
): Promise<ProjectRootSnapshotInput | null> {
  const snapshot = await readProjectSnapshot(reader, rootDirectory, source);
  if (!snapshot.rootDirectory || snapshot.files.length === 0) {
    return null;
  }

  return snapshot;
}

interface SelectedProjectSnapshot {
  selected: ProjectRootSnapshot;
  monorepo: { apps: MonorepoApp[]; workspace: MonorepoWorkspace } | null;
}

async function selectProjectSnapshot(
  reader: ProjectReader,
  rootSnapshot: ProjectRootSnapshotInput,
): Promise<SelectedProjectSnapshot> {
  const treeEntries = await reader.listTree().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/prepare.service"); return [] as RepoTreeEntry[]; });
  const hints = discoverProjectRootHints(
    treeEntries,
    rootSnapshot.fileContents,
    rootSnapshot.packageJson,
  );

  const candidates = (
    await Promise.all(
      hints.map((hint) => loadCandidateSnapshot(reader, hint.rootDirectory, hint.source)),
    )
  ).filter((candidate): candidate is ProjectRootSnapshotInput => Boolean(candidate));

  const selected = applyWorkspaceContext(
    rootSnapshot,
    selectPreferredProjectRoot(rootSnapshot, candidates),
  );
  const monorepo = discoverMonorepoApps(rootSnapshot, candidates);

  return { selected, monorepo };
}

async function readProjectText(
  reader: ProjectReader,
  rootDirectory: string,
  name: string,
): Promise<string | undefined> {
  return reader.readText(joinProjectPath(rootDirectory, name));
}

/**
 * Read only the environment-bearing source files needed by a deployment.
 * This intentionally does not run stack detection or parse Compose: an
 * explicit single-app deployment may coexist with a Compose file that the
 * operator chose not to deploy, while `openship.json.env` must still work.
 */
export async function resolveSourceEnvFromReader(
  reader: ProjectReader,
  rootDirectory = "",
): Promise<ProjectSourceEnv> {
  const normalizedRoot = normalizeProjectRootDirectory(rootDirectory);
  const findOpenship = async (dir: string) =>
    (await reader.listDirectory(dir)).find(
      (file) => file.type !== "dir" && file.name.toLowerCase() === "openship.json",
    )?.name;
  // Same manifest choice as resolveFromReader: the app folder's openship.json by
  // presence, else the repository root's, so the scan and the deploy agree.
  const appOpenship = normalizedRoot ? await findOpenship(normalizedRoot) : undefined;
  const openshipName = appOpenship ?? (await findOpenship(""));
  const openshipDir = appOpenship ? normalizedRoot : "";
  const [openshipContent, envContent] = await Promise.all([
    openshipName ? readProjectText(reader, openshipDir, openshipName) : undefined,
    readProjectText(reader, normalizedRoot, ".env"),
  ]);
  const openship = extractOpenshipConfig(
    openshipContent ? { [openshipName ?? "openship.json"]: openshipContent } : {},
  ).config?.env;
  const rootEnv = {
    ...(envContent ? parseComposeEnvFile(envContent) : {}),
    ...(openship ? envMapToRecord(openship) : {}),
  };

  return {
    ...(Object.keys(rootEnv).length > 0 && { rootEnv }),
    ...(openship && Object.keys(openship).length > 0 && { openshipEnv: openship }),
  };
}

/** Which of `candidates` this directory listing actually holds, in candidate order. */
function presentComposeFiles(files: RepoFile[], candidates: readonly string[]): string[] {
  return candidates.filter((candidate) =>
    files.some((file) => file.name.toLowerCase() === candidate.toLowerCase()),
  );
}

/** Read the first of `names` that yields content. Names are already known present. */
async function readComposeText(
  reader: ProjectReader,
  rootDirectory: string,
  names: string[],
): Promise<string | undefined> {
  for (const name of names) {
    const composeContent = await readProjectText(reader, rootDirectory, name);
    if (composeContent) {
      return composeContent;
    }
  }

  return undefined;
}

/**
 * Read every repo file a compose `env_file:` names, keyed by its resolved
 * repo-relative path — the map {@link parseComposeFile} consumes as
 * `envFileContents`. A path the reader can't return stays absent so the
 * parser reports it on `unsupported` rather than dropping it silently (#1854).
 * An unparsable compose file yields nothing here; toProjectInfo surfaces the
 * real parse error.
 */
async function readComposeEnvFileContents(
  reader: ProjectReader,
  composeContent: string,
  options: {
    envFileContent?: string;
    env?: Record<string, string>;
    composeDirectory?: string;
  },
): Promise<Record<string, string | undefined>> {
  let paths: string[];
  try {
    paths = composeEnvFilePaths(composeContent, options);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/prepare.service");
    return {};
  }
  const entries = await mapConcurrent(paths, 4, async (path) =>
    [path, await reader.readText(path)] as const,
  );
  return Object.fromEntries(entries);
}

/**
 * Resolve project info from either a GitHub repo or a local filesystem path.
 * Both paths converge on detectStack and return the same ProjectInfo shape.
 */
export async function resolveProjectInfo(input: Source): Promise<ProjectInfo> {
  if (input.source !== "local") {
    if (!input.ctx) {
      throw new Error("resolveProjectInfo(github): ctx is required");
    }
    return resolveFromGit(input.ctx, sourceRepositoryRef(input), input.branch, {
      serverId: input.serverId,
      composePath: input.composePath,
      rootDirectory: input.rootDirectory,
      env: input.env,
      expectCompose: input.expectCompose,
    });
  }

  if (env.CLOUD_MODE) {
    throw new Error("Local project resolution is not available in cloud mode");
  }

  // Dynamic import keeps local-source (node:fs) out of the cloud module graph.
  const { resolveFromLocal } = await import("./local-source");
  return resolveFromLocal(input.path, {
    composePath: input.composePath,
    rootDirectory: input.rootDirectory,
    env: input.env,
    expectCompose: input.expectCompose,
  });
}

/**
 * Lightweight source-env resolver for lifecycle paths that intentionally do
 * not inspect Compose (notably explicit single-app deploys). The repository
 * root owns `openship.json`; `rootDirectory` selects the adjacent opt-in `.env`.
 */
export async function resolveProjectSourceEnv(
  input: Source,
  rootDirectory = "",
): Promise<ProjectSourceEnv> {
  if (input.source !== "local") {
    if (!input.ctx) {
      throw new Error("resolveProjectSourceEnv(github): ctx is required");
    }
    const repository = gitRepository(input.ctx, sourceRepositoryRef(input), { serverId: input.serverId });
    const branch = input.branch?.trim() || (await repository.info()).default_branch;
    return resolveSourceEnvFromReader(createGitReader(repository, branch), rootDirectory);
  }

  if (env.CLOUD_MODE) {
    throw new Error("Local project resolution is not available in cloud mode");
  }

  const { resolveSourceEnvFromLocal } = await import("./local-source");
  return resolveSourceEnvFromLocal(input.path, rootDirectory);
}

type RepoMeta = Parameters<typeof toProjectInfo>[0];

/**
 * The project root we settled on, however we got there — the detector's pick or a
 * directory the user pinned. One shape for both so the read → map → overlay tail
 * below stays single-copy: only the RESOLUTION differs between the two paths.
 */
interface ResolvedProjectRoot {
  selected: ProjectRootSnapshot;
  monorepo: { apps: MonorepoApp[]; workspace: MonorepoWorkspace } | null;
  /** Compose filenames to read from, in order. Already confirmed present. */
  composeFiles: string[];
  /** The declared path, when there was one — pins projectType and rootDirectory. */
  declaredComposePath?: string;
}

/** Root by detection: score the candidate directories and probe for compose. */
async function resolveDetectedRoot(
  reader: ProjectReader,
  rootSnapshot: ProjectRootSnapshotInput,
): Promise<ResolvedProjectRoot> {
  const { selected, monorepo } = await selectProjectSnapshot(reader, rootSnapshot);
  return { selected, monorepo, composeFiles: presentComposeFiles(selected.files, COMPOSE_FILES) };
}

/**
 * Root by declaration. Skips `selectPreferredProjectRoot` and
 * `discoverMonorepoApps` on purpose: the user told us where the compose file is,
 * so there is nothing to infer and no sub-app flow to offer.
 */
async function resolveDeclaredRoot(
  reader: ProjectReader,
  composePath: string,
): Promise<ResolvedProjectRoot> {
  const target = parseDeclaredComposePath(composePath);
  // One listing serves both jobs — readProjectSnapshot lists this same directory.
  const snapshotInput = await readProjectSnapshot(reader, target.directory);
  const composeFile = pickDeclaredComposeFile(snapshotInput.files, target, composePath);

  return {
    selected: buildProjectRootSnapshot(snapshotInput),
    monorepo: null,
    composeFiles: [composeFile],
    declaredComposePath: composePath,
  };
}

/**
 * Shared resolution pipeline: snapshot → resolve root → read compose/.env → map.
 * Source-specific work (auth, branch validation, fs stat) lives in the callers.
 */
export async function resolveFromReader(
  reader: ProjectReader,
  repoMeta: RepoMeta,
  selectedBranch: string,
  opts: ResolveOptions = {},
): Promise<ProjectInfo> {
  const rootSnapshot = await readProjectSnapshot(reader, opts.rootDirectory);
  if (opts.rootDirectory !== undefined && rootSnapshot.files.length === 0) {
    throw new ValidationError(
      "The selected app folder is empty or could not be read. Check the folder and repository access, then try again.",
    );
  }
  // A saved build directory need not contain the project's manifest: existing
  // projects can declare services, env, and composePath at the repository root.
  // Prefer a subfolder manifest by presence, not parse success, so a malformed
  // file never silently selects another app's configuration.
  const configSnapshot =
    rootSnapshot.rootDirectory &&
    !rootSnapshot.files.some(
      (file) => file.type !== "dir" && file.name.toLowerCase() === "openship.json",
    )
      ? await readProjectSnapshot(reader)
      : rootSnapshot;
  const routing = extractRootRouting(configSnapshot.fileContents ?? {});
  const openship = extractOpenshipConfig(configSnapshot.fileContents ?? {});

  // Configs SEED defaults; an explicit caller value — the user's own edit,
  // persisted on the project — wins over the repo-declared one. Resolved before
  // the root so a declared path can pre-empt detection; the overlay applied at
  // the end of this function is far too late to relocate the compose read.
  const declaredComposePath = opts.composePath?.trim() || openship.config?.composePath?.trim();
  const root = declaredComposePath
    ? await resolveDeclaredRoot(reader, declaredComposePath)
    : opts.rootDirectory !== undefined
      ? {
          selected: buildProjectRootSnapshot(rootSnapshot),
          monorepo: null,
          composeFiles: presentComposeFiles(rootSnapshot.files, COMPOSE_FILES),
        }
      : await resolveDetectedRoot(reader, rootSnapshot);

  // Native service definitions replace detection. Decide before parsing so an
  // unused development Compose file cannot block them or add its required env
  // into the native scan. An explicitly selected Compose path still validates.
  const useNativeServices = !root.declaredComposePath && !!openship.config?.services?.length;

  // `.env` sits next to the compose file, which is what compose itself resolves
  // against — for a declared root that is the pinned directory, not the repo root.
  const [composeContent, composeEnvContent] = await Promise.all([
    useNativeServices
      ? undefined
      : readComposeText(reader, root.selected.rootDirectory, root.composeFiles),
    readProjectText(reader, root.selected.rootDirectory, ".env"),
  ]);
  if (root.declaredComposePath && !composeContent) {
    throw new ComposePathNotFoundError(
      `Compose file "${root.composeFiles[0]}" at "${root.selected.rootDirectory || "."}" could not be read.`,
    );
  }

  // The repository's explicit shared environment sits above the adjacent .env.
  const interpolationOverrides = {
    ...(openship.config?.env ? envMapToRecord(openship.config.env) : {}),
    ...(opts.env ?? {}),
  };
  const envFileContents =
    composeContent && !useNativeServices
      ? await readComposeEnvFileContents(reader, composeContent, {
          envFileContent: composeEnvContent,
          env: interpolationOverrides,
          composeDirectory: root.selected.rootDirectory,
        })
      : undefined;

  const info = toProjectInfo(
    repoMeta,
    root.selected,
    composeContent,
    selectedBranch,
    composeEnvContent,
    root.monorepo,
    routing,
    {
      declaredCompose:
        !!root.declaredComposePath ||
        (opts.expectCompose === true && !useNativeServices && root.composeFiles.length > 0),
      env: interpolationOverrides,
      envFileContents,
    },
  );
  if (openship.diagnostics) info.configDiagnostics = openship.diagnostics;
  const vercelRaw = Object.entries(configSnapshot.fileContents ?? {}).find(
    ([name]) => name.toLowerCase() === "vercel.json",
  )?.[1];
  if (vercelRaw) {
    const warnings = vercelCompatibilityWarnings(vercelRaw);
    if (warnings.length) {
      info.configDiagnostics ??= { errors: [], warnings: [] };
      info.configDiagnostics.warnings.push(...warnings);
    }
  }
  const overlaid = applyOpenshipOverlay(info, openship.config);
  // A scan suggests roles; it must not start a queue or scheduler implicitly,
  // including when the destination cannot run roles. Explicit [] is an opt-out.
  const presets = (STACKS[overlaid.stack] as StackDefinition).defaultRoles;
  if (
    overlaid.roles === undefined &&
    presets?.length &&
    !overlaid.services?.length &&
    !root.monorepo
  ) {
    const roles = resolveStackRoles({
      defaultRoles: presets,
      deps: Object.keys(collectDependencies(root.selected.fileContents, "roles")),
      files: root.selected.files.map((file) => file.name),
    });
    if (roles.length) overlaid.rolePresets = roles.map(runtimeRoleDefinition);
  }
  // Log both syntax diagnostics and overrides rejected by workspace discovery.
  // Scans expose the same diagnostics to SDK, CLI and dashboard callers.
  if (overlaid.configDiagnostics) {
    errorDiagnostics.warn("platform/engine/modules/deployments/prepare.service",
      `[deployment config] ${repoMeta.full_name}: ` +
        [...overlaid.configDiagnostics.errors, ...overlaid.configDiagnostics.warnings].join(" · "),
    );
  }

  if (root.declaredComposePath || opts.rootDirectory !== undefined) {
    // The compose directory IS this project's root — it anchors every relative
    // `build:` context. A saved project directory is authoritative too; neither
    // can be relocated by an openship.json default after the source was read.
    overlaid.rootDirectory = root.selected.rootDirectory || "./";
  }
  if (root.declaredComposePath) {
    overlaid.composePath = root.declaredComposePath;
  }
  return overlaid;
}

function sourceRepositoryRef(input: Exclude<Source, { source: "local" }>): GitRepositoryRef {
  return { provider: input.source === "github" ? "github" : input.provider, namespace: input.owner, name: input.repo };
}

async function resolveFromGit(
  ctx: RequestContext,
  ref: GitRepositoryRef,
  branch?: string,
  opts: ResolveOptions = {},
): Promise<ProjectInfo> {
  const repository = gitRepository(ctx, ref, { serverId: opts.serverId });
  const info = await repository.info({ withBranches: true });
  const requestedBranch = branch?.trim();
  const selectedBranch = requestedBranch || info.default_branch;

  if (requestedBranch && !await repository.latestCommit(selectedBranch)) {
    throw new Error(`Branch "${selectedBranch}" was not found for ${ref.namespace}/${ref.name}`);
  }

  return resolveFromReader(createGitReader(repository, selectedBranch), info, selectedBranch, opts);
}

function toProjectInfo(
  repo: {
    name: string;
    full_name: string;
    owner: string;
    private: boolean;
    default_branch: string;
    selected_branch?: string;
    clone_url?: string;
    html_url?: string;
    branches?: { name: string }[];
    branches_has_more?: boolean;
  },
  projectRoot: ProjectRootSnapshot,
  composeContent?: string,
  selectedBranch?: string,
  composeEnvContent?: string,
  monorepo?: { apps: MonorepoApp[]; workspace: MonorepoWorkspace } | null,
  routing?: RoutingConfig,
  opts?: {
    /** The caller resolved a declared `composePath`: parse + classify as a
     *  services project even when stack detection wouldn't say so on its own
     *  (a non-standard filename like `stack.yml` matches no root marker). */
    declaredCompose?: boolean;
    /** See {@link ResolveOptions.env}. */
    env?: Record<string, string>;
    /** Contents of service `env_file` targets, keyed by resolved repo path
     *  (see {@link composeEnvFilePaths}). Undefined = nothing was read, so the
     *  parser reports each declared file it cannot see (#1854). */
    envFileContents?: Record<string, string | undefined>;
  },
): ProjectInfo {
  const stack = projectRoot.stack;
  const rootEnv = composeEnvContent ? parseComposeEnvFile(composeEnvContent) : {};

  let services: ComposeService[] | undefined;
  let missingRequiredEnv: ComposeMissingVariable[] | undefined;
  let unsupportedCompose: ComposeUnsupportedField[] | undefined;
  if (composeContent && (opts?.declaredCompose || stack.projectType === "services")) {
    try {
      const parsed = parseComposeFile(composeContent, {
        envFileContent: composeEnvContent,
        env: opts?.env,
        composeDirectory: projectRoot.rootDirectory,
        envFileContents: opts?.envFileContents,
      });
      services = parsed.services;
      // Values the file demands (`${VAR:?…}`) that nothing here supplied. NOT an
      // error: the scan runs before the user has filled the wizard's env form, so
      // this is the list to prompt for, not a reason to refuse the repo (#472).
      if (parsed.missingRequired.length > 0) missingRequiredEnv = parsed.missingRequired;
      // Keys we can't honor, so the wizard can show what won't carry over instead
      // of the file quietly deploying as something else (#533).
      if (parsed.unsupported.length > 0) unsupportedCompose = parsed.unsupported;
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/prepare.service");
      // Surface the broken file — an unusable file (invalid YAML), which is all
      // the parser throws for now. Swallowing it returns a services project with
      // ZERO services — the wizard then shows nothing to deploy and no reason
      // why (issue #339). True whether the path was declared or detected: we
      // only parse when compose IS this root's stack.
      const detail = err instanceof Error && err.message ? err.message : "Unknown parser error";
      const where = opts?.declaredCompose ? ` at "${projectRoot.rootDirectory || "."}"` : "";
      throw new ComposeConfigurationError(
        `Could not parse the Docker Compose file${where}: ${detail}`,
        { cause: err },
      );
    }

    // A BLOCKING key refuses the import, outside the parse try/catch so it never
    // reads as "could not parse" — the file is valid, it just asks for something
    // that cannot be deployed faithfully. Unlike a missing env value (#472) there
    // is nothing the wizard could collect to resolve it: the file has to change.
    // Proceeding is the #533 failure mode — a service the author pinned to a VPN
    // sidecar's namespace comes up with its own interface, egressing in the clear
    // and looking healthy throughout.
    const blocking = blockingComposeFields(unsupportedCompose ?? []);
    if (blocking.length > 0) {
      const where = opts?.declaredCompose ? ` at "${projectRoot.rootDirectory || "."}"` : "";
      throw new ComposeConfigurationError(
        `The Docker Compose file${where} declares options Openship can't deploy faithfully:\n` +
          describeBlockingComposeFields(blocking),
      );
    }
  }

  // Monorepo wins over the single-root projectType: when the root has a workspace
  // manifest AND we found 2+ deployable apps, expose the multi-app flow. The
  // `selected` root provides a single-app fallback if the user chooses to deploy
  // just one.
  const isMonorepo = !services && monorepo && monorepo.apps.length >= 2;
  const projectType: ProjectType = opts?.declaredCompose
    ? "services"
    : isMonorepo
      ? "monorepo"
      : stack.projectType;

  return {
    repository: {
      name: repo.name,
      full_name: repo.full_name,
      owner: { login: repo.owner },
      private: repo.private,
      default_branch: repo.default_branch,
      selected_branch: selectedBranch || repo.default_branch,
      clone_url: repo.clone_url,
      html_url: repo.html_url,
      branches: repo.branches,
      branches_has_more: repo.branches_has_more,
    },
    stack: stack.stack,
    projectType,
    category: stack.category,
    // detectPackageManager()'s "unknown" fallback (no manifest anywhere in this
    // root) is an internal sentinel, not a real package manager — PackageManagerEnum
    // (project.schema.ts) never included it, so echoing it back verbatim here let
    // the client round-trip it straight into project creation and 400 with
    // "Expected union value" (issue #415). "npm" mirrors the client's own
    // `|| "npm"` fallback default (DEFAULT_DEPLOYMENT_CONFIG) — same reasonable
    // default, now applied where the value is actually produced.
    packageManager: stack.packageManager === "unknown" ? "npm" : stack.packageManager,
    buildCommand: stack.buildCommand,
    installCommand: stack.installCommand,
    startCommand: stack.startCommand,
    buildImage: stack.buildImage,
    outputDirectory: stack.outputDirectory,
    rootDirectory: projectRoot.rootDirectory || "./",
    productionPaths: stack.productionPaths,
    port: stack.port,
    ...(services && { services }),
    ...(missingRequiredEnv && { missingRequiredEnv }),
    ...(unsupportedCompose && { unsupportedCompose }),
    ...(isMonorepo && monorepo
      ? { monorepoApps: monorepo.apps, monorepoWorkspace: monorepo.workspace }
      : {}),
    ...(Object.keys(rootEnv).length > 0 && { rootEnv }),
    ...(routing && { routing }),
  };
}
