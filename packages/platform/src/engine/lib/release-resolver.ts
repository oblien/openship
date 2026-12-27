/**
 * ONE resolver for a prebuilt release/dist directory, generalizing the two
 * near-identical copies that used to live in migration/openship-dist.ts and the
 * retired webmail dist shipper. A release-source project (or the
 * openship-instance app) deploys the directory this returns as `localPath` with
 * no build.
 *
 * Three-slot resolution (unchanged from the originals):
 *   1. env override           → point at a local dist (Docker/CI/air-gapped)
 *   2. repo-local dev path     → the checkout's built dist
 *   3. <dataDir>/<project ID or built-in name>-dist/v<version>/ → cache; downloaded on miss, from a
 *      GitHub release asset OR an external HTTPS tarball, sha256-verified.
 *
 * Also exposes the "latest version" lookup used by the release-drift banner,
 * reusing the same GitHub Releases shape the CLI/desktop self-update use.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { existsSync } from "node:fs";
import { releaseCacheDir, releaseCacheEntry } from "./release-cache";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GithubReleasePayload, ReleaseSource } from "@repo/core";
import { RELEASE_VERSION_PATTERN, ValidationError, releaseArtifactKind, renderAssetName, validateReleaseRepository } from "@repo/core";
import type { ExecutionContext } from "../../context";
import { APP_VERSION } from "./app-version";
import { fetchAndExtractRelease } from "./release-download";
import { safeFetch } from "./safe-fetch";

const __dirname = (() => {
  try {
    return resolve(fileURLToPath(import.meta.url), "..");
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/release-resolver");
    return process.cwd();
  }
})();

/** apps/api/ directory — repo-local dist anchors + package.json read. */
const sourceRoot = resolve(__dirname, "../../../../..");
const API_ROOT = process.env.OPENSHIP_API_ROOT ?? (
  existsSync(join(sourceRoot, "packages/platform/src/engine/lib/release-resolver.ts"))
    ? join(sourceRoot, "apps/api")
    : resolve(__dirname, "../..")
);

/**
 * Resolve a path relative to apps/api/. Consumers use this for their
 * slot-2 repo-local dev dist anchor instead of re-deriving __dirname:
 *   openship → apiRootPath("release-dist")
 *   webmail  → apiRootPath("..", "email", "dist")
 */
export function apiRootPath(...segments: string[]): string {
  return resolve(API_ROOT, ...segments);
}

/**
 * The API's own version (mono-version default for openship/webmail dists).
 *
 * Returns the version EMBEDDED at build time — never package.json off disk. The
 * desktop ships the API as a `bun build --compile` binary where
 * `import.meta.url` is `/$bunfs/root`, so `API_ROOT` resolves to `/` and the
 * old `readFileSync(join(API_ROOT, "package.json"))` threw
 * `ENOENT: /package.json`. That took down webmail deploys and
 * migrate-to-server before they ever reached the release download, and forced
 * catalog-source.ts to wrap this in a try/catch (which silently disabled the
 * `minEngine` gate). `APP_VERSION` comes from a JSON *import*, which bun inlines
 * into the binary, so it works from source, from Docker, and compiled.
 */
export function readApiVersion(): string {
  return APP_VERSION;
}

export class ReleaseDistMissingError extends Error {
  readonly code = "RELEASE_DIST_MISSING" as const;
  constructor(
    public readonly name: string,
    distPath: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Release dist for "${name}" not found at ${distPath}. Build it locally, ` +
        `set its env override to a prebuilt dir, or ensure the release asset exists.`,
      options,
    );
    this.name = "ReleaseDistMissingError";
  }
}

export interface ReleaseDistSpec {
  /** Default asset prefix and display name, e.g. "openship" or a project slug. */
  name: string;
  /** Project archives use an immutable namespace. Built-in distributions use name. */
  projectId?: string;
  /** Semver (leading "v" tolerated). */
  version: string;
  source: ReleaseSource;
  /** Slot-1 env var name (e.g. "OPENSHIP_RELEASE_DIST_PATH"). */
  envOverride?: string;
  /** Subdir joined under the env-override dir (webmail joins "dist"). */
  envOverrideSubdir?: string;
  /** Slot-2 absolute repo-local dev dist path. */
  repoLocalPath?: string;
  /** Slot-3 cache root (default OPENSHIP_DATA_DIR ?? ~/.openship). */
  dataDir?: string;
}

export interface ReleaseDistResult {
  dir: string;
  version: string;
  asset?: string;
  origin: "env" | "repo-local" | "cache-hit" | "downloaded";
}

/** Resolve (and download on miss) the prebuilt dist directory for a release source. */
export async function resolveReleaseDist(spec: ReleaseDistSpec): Promise<ReleaseDistResult> {
  const version = spec.version.replace(/^v/i, "");
  if (!RELEASE_VERSION_PATTERN.test(version)) throw new ValidationError("Invalid release version.");
  const tag = `v${version}`;

  // Slot 1: env override.
  if (spec.envOverride) {
    const raw = process.env[spec.envOverride];
    if (raw) {
      const dir = spec.envOverrideSubdir ? resolve(raw, spec.envOverrideSubdir) : resolve(raw);
      if (existsSync(dir)) return { dir, version, origin: "env" };
      throw new ReleaseDistMissingError(spec.name, dir);
    }
  }

  // Slot 2: repo-local dev path.
  if (spec.repoLocalPath && existsSync(spec.repoLocalPath)) {
    return { dir: spec.repoLocalPath, version, origin: "repo-local" };
  }

  // Slot 3: cache; download on miss.
  const cacheDir = releaseCacheDir(spec.projectId ?? spec.name, spec.dataDir);
  const { target: cachedTarget, exists } = releaseCacheEntry(cacheDir, tag);
  if (exists) return { dir: cachedTarget, version, origin: "cache-hit" };

  const src = spec.source;
  try {
    if (src.mode === "url") {
      const assetUrl = subst(src.distUrl ?? "", version, tag);
      if (!assetUrl) throw new Error("release source mode=url is missing distUrl");
      const res = await fetchAndExtractRelease({
        tag,
        cacheDir,
        assetUrl,
        shaUrl: src.sha256Url ? subst(src.sha256Url, version, tag) : undefined,
        sha256: src.sha256,
        envOverride: spec.envOverride,
      });
      return { dir: res.path, version, asset: assetUrl, origin: "downloaded" };
    }
    // GitHub-Releases mode.
    const asset = renderAssetName(src.assetTemplate ?? `${spec.name}-{tag}-{os}-{arch}.tar.gz`, {
      version,
      os: src.os,
      arch: src.arch,
    });
    const res = await fetchAndExtractRelease({ repo: src.repo, asset, tag, cacheDir });
    return { dir: res.path, version, asset, origin: "downloaded" };
  } catch (err) {
    observeCaughtError(err, "platform/engine/lib/release-resolver");
    throw new ReleaseDistMissingError(spec.name, cachedTarget, { cause: err });
  }
}

/** Non-throwing, no-download variant (env + repo-local + already-cached only). */
export function resolveReleaseDistOrNull(spec: ReleaseDistSpec): string | null {
  const version = spec.version.replace(/^v/i, "");
  if (!RELEASE_VERSION_PATTERN.test(version)) return null;
  if (spec.envOverride) {
    const raw = process.env[spec.envOverride];
    if (raw) {
      const dir = spec.envOverrideSubdir ? resolve(raw, spec.envOverrideSubdir) : resolve(raw);
      return existsSync(dir) ? dir : null;
    }
  }
  if (spec.repoLocalPath && existsSync(spec.repoLocalPath)) return spec.repoLocalPath;
  try {
    const entry = releaseCacheEntry(releaseCacheDir(spec.projectId ?? spec.name, spec.dataDir), `v${version}`);
    return entry.exists ? entry.target : null;
  } catch (err) {
    observeCaughtError(err, "platform/engine/lib/release-resolver");
    return null;
  }
}

function subst(s: string, version: string, tag: string): string {
  return s.replaceAll("{version}", version).replaceAll("{tag}", tag);
}

// ─── Latest-version lookup (drift) ─────────────────────────────────────────────

/**
 * Both identities a published release carries.
 *
 * `version` is normalized for drift comparison and persistence; `tag` is the
 * publisher's exact value for templates. Keeping both is load-bearing for
 * container releases: GitHub tag `v1.2.3` must render `{tag}` as `v1.2.3`, not
 * as the normalized `1.2.3`.
 */
export interface ResolvedReleaseVersion {
  version: string;
  tag: string;
}

export class ReleaseVersionUnavailableError extends Error {
  readonly code = "RELEASE_VERSION_UNAVAILABLE" as const;

  constructor(source: ReleaseSource) {
    const target =
      source.mode === "github"
        ? source.repo
          ? `GitHub repository ${source.repo}`
          : "the configured GitHub repository"
        : "the configured version URL";
    const guidance = source.mode === "github" && releaseArtifactKind(source) === "image"
      ? "Check that the repository has a published release and that your GitHub connection can read it. You can also set pinnedVersion to an existing release tag."
      : "Set pinnedVersion or make the upstream version source available.";
    super(`Could not resolve a release version from ${target}. ${guidance}`);
    this.name = "ReleaseVersionUnavailableError";
  }
}

function resolvedVersion(raw: string | null | undefined): ResolvedReleaseVersion | null {
  const tag = raw?.trim();
  if (!tag) return null;
  return { version: tag.replace(/^v/i, ""), tag };
}

/** Fetch a repo's latest published release (best-effort; null on any failure). */
export async function fetchLatestRelease(repo: string): Promise<GithubReleasePayload | null> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "openship" },
      signal: ctl.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return null;
    return (await res.json()) as GithubReleasePayload;
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/release-resolver");
    return null;
  }
}

/** Latest published GitHub tag with both normalized + exact identities. */
export async function resolveLatestGitHubReleaseVersion(
  repo: string,
): Promise<ResolvedReleaseVersion | null> {
  const release = await fetchLatestRelease(repo);
  return resolvedVersion(release?.tag_name);
}

/** A private tag belongs to the requesting actor. Never publish it in the shared update cache. */
export async function resolvePrivateGitHubImageRelease(
  source: ReleaseSource,
  ctx: ExecutionContext,
): Promise<ResolvedReleaseVersion | null> {
  const repo = source.repo;
  if (source.mode !== "github" || releaseArtifactKind(source) !== "image" || !repo || validateReleaseRepository(repo))
    return null;
  const [owner, name] = repo.split("/") as [string, string];
  try {
    const { canUseGitHubRepo } = await import("../modules/github/github-access");
    if (!(await canUseGitHubRepo(ctx, { owner, repo: name }, "read"))) return null;
    const { githubFetch } = await import("../modules/github/github.auth");
    const result = await githubFetch<GithubReleasePayload>({
      ctx,
      owner,
      repo: name,
      url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/latest`,
      signal: AbortSignal.timeout(8_000),
    });
    return resolvedVersion(result.tag_name);
  } catch (error) {
    observeCaughtError(error, "platform/engine/lib/release-resolver");
    return null;
  }
}

/** Latest release tag (leading "v" stripped), or null. Compatibility wrapper. */
export async function resolveLatestReleaseTag(repo: string): Promise<string | null> {
  return (await resolveLatestGitHubReleaseVersion(repo))?.version ?? null;
}

/**
 * Newest version a release source advertises (leading "v" stripped), or null.
 * github → latest release tag; url → a `versionUrl` returning either JSON
 * (`version`/`tag_name`) or a bare version string. Ignores `pinnedVersion` —
 * this is "what's the newest out there", the drift banner's `latest`. SSRF-
 * guarded (HTTPS + DNS pinning; private networks only on self-hosted),
 * best-effort (null on any failure).
 */
export async function resolveLatestReleaseVersion(
  source: ReleaseSource,
): Promise<ResolvedReleaseVersion | null> {
  if (source.mode === "url") {
    if (!source.versionUrl) return null;
    return fetchVersionFromUrl(source.versionUrl);
  }
  return source.repo ? resolveLatestGitHubReleaseVersion(source.repo) : null;
}

/**
 * Resolve the version a deployment should ship. Explicit webhook/manual input
 * wins, then a configured pin, then the latest upstream release. An unavailable
 * arbitrary upstream never silently borrows Openship's own API version.
 */
export async function resolveReleaseVersion(
  source: ReleaseSource,
  opts?: { version?: string; ctx?: ExecutionContext },
): Promise<ResolvedReleaseVersion> {
  const resolved =
    resolvedVersion(opts?.version) ??
    resolvedVersion(source.pinnedVersion) ??
    (await resolveLatestReleaseVersion(source)) ??
    (opts?.ctx ? await resolvePrivateGitHubImageRelease(source, opts.ctx) : null);
  if (!resolved) throw new ReleaseVersionUnavailableError(source);
  return resolved;
}

/** Newest normalized version, or null. Compatibility wrapper for drift callers. */
export async function resolveLatestVersion(source: ReleaseSource): Promise<string | null> {
  return (await resolveLatestReleaseVersion(source))?.version ?? null;
}

async function fetchVersionFromUrl(url: string): Promise<ResolvedReleaseVersion | null> {
  try {
    // User-controlled URL: safeFetch resolves once, validates + pins the chosen
    // IP, and repeats that validation for every redirect. Project-scoped
    // callers cannot use the control plane to read private network services,
    // including on self-hosted instances.
    const res = await safeFetch(url, {
      headers: { "User-Agent": "openship" },
      timeoutMs: 10_000,
      maxRedirects: 5,
      maxBodyBytes: 8192,
      allowPrivate: false,
    });
    if (!res.ok) return null;
    const body = (await res.text()).trim();
    if (!body) return null;
    // JSON { version | tag_name } first, else treat the body as a bare version.
    if (body.startsWith("{")) {
      try {
        const parsed = JSON.parse(body) as { version?: unknown; tag_name?: unknown };
        const v = typeof parsed.version === "string" ? parsed.version : parsed.tag_name;
        return typeof v === "string" ? resolvedVersion(v) : null;
      } catch {
        return null;
      }
    }
    return resolvedVersion(body);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/release-resolver");
    return null;
  }
}
