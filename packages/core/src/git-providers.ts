/** Public provider metadata shared by the picker, admission and adapter registry.
 * Capabilities describe implemented features; connection permissions are checked separately.
 */
export interface GitProviderDefinition {
  id: string;
  name: string;
  icon: string;
  webBaseUrl: string;
  commitPath: string;
  commitsPath: string;
  /** Namespace grammar for public repository links (Enterprise hosts use configured connections). */
  namespacePattern: string;
  namespaceLabel: string;
  avatarUrl?: (namespace: string, size: number) => string;
  grantTypes: { root: string; namespace: string; repository: string };
  /** Optional unauthenticated, fixed-origin raw file endpoint for deploy-link branding. */
  publicFiles?: { baseUrl: string; defaultRef: string };
  capabilities: {
    /** Workspace token connections may select an HTTPS origin other than webBaseUrl. */
    customOrigins?: boolean;
    buildCheckout?: GitBuildCheckout["method"];
    webhooks: boolean;
    checks: boolean;
    pullRequests: boolean;
    sourceChanges: boolean;
    workflows: boolean;
  };
}

/** Transient, authorized source for one build. URLs and credentials are never deployment metadata. */
export type GitBuildCheckout =
  | { method: "archive"; url: string }
  | { method: "git"; url: string; commit: string; auth?: { username: string; token: string } };

/** A namespace is a full path, not necessarily a single account name. */
export interface GitRepositoryRef {
  provider: string;
  namespace: string;
  name: string;
}

/** Only canonical decimal IDs can round-trip through GitHub's numeric API. */
export function parseGitHubId(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && String(id) === value ? id : null;
}

export const GITHUB_PROVIDER = {
  id: "github",
  name: "GitHub",
  icon: "github",
  webBaseUrl: "https://github.com",
  commitPath: "commit",
  commitsPath: "commits",
  namespaceLabel: "org",
  avatarUrl: (namespace: string, size: number) =>
    `https://github.com/${encodeURIComponent(namespace)}.png?size=${size}`,
  namespacePattern: "^[a-zA-Z0-9-]+$",
  grantTypes: {
    root: "github",
    namespace: "github_installation",
    repository: "github_repository",
  },
  publicFiles: { baseUrl: "https://raw.githubusercontent.com", defaultRef: "HEAD" },
  capabilities: {
    buildCheckout: "archive",
    webhooks: true,
    checks: true,
    pullRequests: true,
    sourceChanges: true,
    workflows: true,
  },
} as const satisfies GitProviderDefinition;

const pushDeployCapabilities = {
  buildCheckout: "git",
  customOrigins: true,
  webhooks: true,
  checks: false,
  pullRequests: false,
  sourceChanges: false,
  workflows: false,
} as const;

export const GITLAB_PROVIDER = {
  id: "gitlab",
  name: "GitLab",
  icon: "gitlab",
  webBaseUrl: "https://gitlab.com",
  commitPath: "-/commit",
  commitsPath: "-/commits",
  namespaceLabel: "group",
  namespacePattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$",
  grantTypes: { root: "gitlab", namespace: "gitlab_namespace", repository: "gitlab_repository" },
  capabilities: pushDeployCapabilities,
} as const satisfies GitProviderDefinition;

export const GITEA_PROVIDER = {
  id: "gitea",
  capabilities: pushDeployCapabilities,
  name: "Gitea",
  icon: "git-branch",
  webBaseUrl: "https://gitea.com",
  commitPath: "commit",
  commitsPath: "commits/branch",
  namespaceLabel: "org",
  namespacePattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*$",
  grantTypes: { root: "gitea", namespace: "gitea_namespace", repository: "gitea_repository" },
} as const satisfies GitProviderDefinition;

export const DEFAULT_GIT_PROVIDER: string = GITHUB_PROVIDER.id;
export const PUBLIC_GIT_PROVIDERS = Object.freeze([GITHUB_PROVIDER, GITLAB_PROVIDER] as const);
export const GIT_PROVIDERS = Object.freeze([
  GITHUB_PROVIDER,
  GITLAB_PROVIDER,
  GITEA_PROVIDER,
] as const);

/** The original Git settings URL opens the default provider. */
export function gitProviderSettingsHref(provider: string) {
  return provider === DEFAULT_GIT_PROVIDER ? "/settings?tab=git" : `/settings?tab=git&provider=${encodeURIComponent(provider)}`;
}

export type RegisteredGitProvider = (typeof GIT_PROVIDERS)[number];
export type InstanceGitProvider = Extract<RegisteredGitProvider, { capabilities: { customOrigins: true } }>;

export function gitProviderForRoot(type: string) {
  return GIT_PROVIDERS.find(({ grantTypes }) => grantTypes.root === type);
}

/** Only namespace and repository grants can be issued to a scoped principal. */
export function gitProviderForGrant(resourceType: string) {
  return GIT_PROVIDERS.find(
    ({ grantTypes }) =>
      grantTypes.namespace === resourceType || grantTypes.repository === resourceType,
  );
}

export function gitGrantTarget(
  provider: Pick<GitProviderDefinition, "grantTypes">,
  resourceType: string,
  resourceId: string,
) {
  const slash = resourceId.lastIndexOf("/");
  return resourceType === provider.grantTypes.repository && slash >= 0
    ? { owner: resourceId.slice(0, slash), repo: resourceId.slice(slash + 1) }
    : { owner: resourceId, repo: null };
}

export function gitProviderDefinition(
  id: string | null | undefined,
): GitProviderDefinition | undefined {
  return GIT_PROVIDERS.find((provider) => provider.id === (id ?? DEFAULT_GIT_PROVIDER));
}

function isGitNamespace(provider: GitProviderDefinition, namespace: string) {
  return typeof namespace === "string" && new RegExp(provider.namespacePattern).test(namespace);
}

export function isGitRepositoryPath(provider: GitProviderDefinition, namespace: string, name: string) {
  return (
    isGitNamespace(provider, namespace) &&
    typeof name === "string" && /^[\w.-]+$/.test(name) && name !== "." && name !== ".."
  );
}

/** Token connections accept HTTPS origins, including a non-default port. */
export function normalizeGitInstanceUrl(input: string): string | null {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(input.trim())) return null;
  try {
    return new URL(input.trim()).origin;
  } catch {
    // diagnostics-ignore: incomplete or invalid form input.
    return null;
  }
}

/** Preserve existing repository, grant and delivery identities on the public host.
 * An @ prefix cannot collide with an upstream GitLab or Gitea namespace. */
export function gitInstanceNamespace(provider: GitProviderDefinition, origin: string, namespace: string) {
  return origin === provider.webBaseUrl ? namespace : `@${new URL(origin).host}/${namespace}`;
}

export function gitInstanceLocation(provider: GitProviderDefinition, owner: string) {
  const separator = owner.indexOf("/");
  // Preview Gitea projects stored host/owner before instance namespaces
  // acquired the @ prefix. Only Gitea forbids nested namespaces here.
  if (provider.id === GITEA_PROVIDER.id && separator > 0 && !owner.startsWith("@")) {
    const host = owner.slice(0, separator);
    const namespace = owner.slice(separator + 1);
    const origin = normalizeGitInstanceUrl("https://" + host);
    if (!origin || origin !== "https://" + host || host.includes(":") || !host.includes(".") ||
        PUBLIC_GIT_PROVIDERS.some(p => p.webBaseUrl === origin) || !isGitNamespace(provider, namespace))
      return null;
    return { origin, namespace };
  }
  if (!owner.startsWith("@"))
    return { origin: provider.webBaseUrl, namespace: owner };
  if (separator < 2 || !provider.capabilities.customOrigins) return null;
  const origin = normalizeGitInstanceUrl("https://" + owner.slice(1, separator));
  const namespace = owner.slice(separator + 1);
  if (!origin || !isGitNamespace(provider, namespace)) return null;
  if (gitInstanceNamespace(provider, origin, namespace) !== owner) return null;
  return { origin, namespace };
}

/** GitHub App installations resolve their Enterprise origin in the GitHub adapter. */
export function gitRepositoryUrl(
  provider: string | null | undefined,
  owner?: string | null,
  repo?: string | null,
): string | undefined {
  const definition = gitProviderDefinition(provider);
  if (!definition || !owner || !repo) return undefined;
  const location = gitInstanceLocation(definition, owner);
  if (!location) return undefined;
  return `${location.origin}/${location.namespace.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(repo)}.git`;
}

/** Public UI links use provider metadata; unknown providers never link to GitHub. */
export function gitRepositoryLink(
  provider: string | null | undefined,
  owner?: string | null,
  repo?: string | null,
  revision?: string | null,
): string | undefined {
  const definition = gitProviderDefinition(provider);
  const cloneUrl = gitRepositoryUrl(provider, owner, repo);
  if (!definition || !cloneUrl) return undefined;
  const url = cloneUrl.slice(0, -4);
  return revision ? `${url}/${definition.commitPath}/${encodeURIComponent(revision)}` : url;
}

export interface GitRepositoryLocation {
  provider: string;
  owner: string;
  repo: string;
  url: string;
}

/** Known provider origins only. Never turn a source link into an arbitrary fetch URL. */
export function parseGitRepositoryUrl(value: string): GitRepositoryLocation | null {
  if (value.length > 2000) return null;
  try {
    const url = new URL(value.trim().replace(/^git@([^/:]+):/, "https://$1/"));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    )
      return null;
    const provider = PUBLIC_GIT_PROVIDERS.find(
      (item) => new URL(item.webBaseUrl).hostname === url.hostname.replace(/^www\./, ""),
    );
    if (!provider) return null;
    const parts = url.pathname.replace(/\/+$/, "").slice(1).split("/");
    const repo = parts.pop()?.replace(/\.git$/, ""),
      owner = parts.join("/");
    if (!repo || !isGitRepositoryPath(provider, owner, repo)) return null;
    return { provider: provider.id, owner, repo, url: `${provider.webBaseUrl}/${owner}/${repo}` };
  } catch {
    // diagnostics-ignore: malformed external repository input is expected.
    return null;
  }
}

export function parseGitRepositoryReference(
  value: string,
  provider = DEFAULT_GIT_PROVIDER,
): GitRepositoryLocation | null {
  const definition = gitProviderDefinition(provider);
  if (!definition) return null;
  const input = value.trim();
  if (definition.capabilities.customOrigins) {
    if (input.length > 2000) return null;
    const remote = /^(https:\/\/[^/?#@\\\s]+)\/(.+)$/i.exec(input);
    const origin = remote ? normalizeGitInstanceUrl(remote[1]!) : definition.webBaseUrl;
    if (!origin) return null;
    const parts = (remote?.[2] ?? input).replace(/\/$/, "").split("/");
    const repo = parts.pop()?.replace(/\.git$/, "");
    const owner = remote
      ? gitInstanceNamespace(definition, origin, parts.join("/"))
      : parts.join("/");
    const location = gitInstanceLocation(definition, owner);
    if (!repo || !location || !isGitRepositoryPath(definition, location.namespace, repo)) return null;
    const hostname = new URL(location.origin).hostname.replace(/^www\./, "");
    if (PUBLIC_GIT_PROVIDERS.some(p => p.id !== provider && new URL(p.webBaseUrl).hostname === hostname))
      return null;
    const url = gitRepositoryLink(provider, owner, repo);
    return url ? { provider, owner, repo, url } : null;
  }
  const parsed = parseGitRepositoryUrl(input.includes(":") ? input : `${definition.webBaseUrl}/${input}`);
  return parsed?.provider === definition.id ? parsed : null;
}
