import {
  AppError,
  GITLAB_PROVIDER,
  gitInstanceLocation,
  gitInstanceNamespace,
  gitRepositoryUrl,
  isGitRepositoryPath,
  normalizeGitInstanceUrl,
  type GitProviderDefinition,
  type GitRepositoryRef,
} from "@repo/core";
import { safeFetch } from "../../lib/safe-fetch";
import { readBoundedResponseText } from "@repo/core/bounded-response";

const maxBytes = 16 * 1024 * 1024;
export interface InstanceConnection {
  origin: string;
  token?: string;
  source: "token" | "cli";
}
type RequestOptions = { method?: string; body?: string; signal?: AbortSignal | null };

/** Branches, subgroups and file paths may contain slashes but cannot change API routes. */
export function segment(value: string) {
  if (
    /[\\\u0000-\u001f\u007f]|%(?:2e|2f|5c)/i.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new AppError("Invalid Git request path", 400);
  return encodeURIComponent(value);
}

export function instanceRequest(provider: GitProviderDefinition, connection: InstanceConnection) {
  const { origin, token } = connection;
  if (normalizeGitInstanceUrl(origin) !== origin)
    throw new AppError(
      "Enter an HTTPS instance URL without a path, credentials, query or fragment.",
      400,
    );
  if (token !== undefined && !/^[\x21-\x7e]+$/.test(token))
    throw new AppError("Invalid Git access token", 400);
  const gitlab = provider.id === GITLAB_PROVIDER.id;
  return async function request<T>(
    path: string,
    params: Record<string, string> = {},
    options: RequestOptions = {},
  ): Promise<T> {
    if (!path || /[?#\\\s]|^(?:[a-z]+:|\/)|(?:^|\/)(?:\.|%(?:25)*2e){1,2}(?:\/|%(?:25)*2f|$)/i.test(path))
      throw new AppError("Invalid Git API path", 400);
    const url = new URL(origin + (gitlab ? "/api/v4/" : "/api/v1/") + path);
    url.search = new URLSearchParams(params).toString();
    const headers = {
      ...(token ? { Authorization: (gitlab ? "Bearer " : "token ") + token } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    };
    options.signal?.throwIfAborted();
    const { env } = await import("../../config/env");
    const response =
      origin === GITLAB_PROVIDER.webBaseUrl && gitlab
        ? await fetch(url, {
            ...options,
            headers,
            redirect: "error",
            signal: options.signal
              ? AbortSignal.any([options.signal, AbortSignal.timeout(20000)])
              : AbortSignal.timeout(20000),
          })
        : await safeFetch(url.href, {
            ...options,
            headers,
            signal: options.signal,
            allowPrivate: !env.CLOUD_MODE,
            maxRedirects: 0,
            maxBodyBytes: maxBytes,
            timeoutMs: 20000,
          });
    if (!response.ok) {
      if ("body" in response) await response.body?.cancel();
      throw new AppError(
        `${provider.name} request failed (HTTP ${response.status})`,
        response.status,
        provider.id.toUpperCase() + "_API_ERROR",
      );
    }
    if (response.status === 204) return undefined as T;
    try {
      return JSON.parse(
        "body" in response
          ? await readBoundedResponseText(response, maxBytes, provider.name + " response")
          : await response.text(),
      ) as T;
    } catch {
      options.signal?.throwIfAborted();
      throw new AppError(
        provider.name + " returned an invalid or oversized response.",
        502,
        provider.id.toUpperCase() + "_RESPONSE_INVALID",
      );
    }
  };
}
export type InstanceRequest = ReturnType<typeof instanceRequest>;

export function instanceProject(
  provider: GitProviderDefinition,
  ref: GitRepositoryRef,
  upstream?: { path: string; name: string },
) {
  const location = gitInstanceLocation(provider, ref.namespace);
  if (
    ref.provider !== provider.id ||
    !location ||
    !isGitRepositoryPath(provider, location.namespace, ref.name)
  )
    throw new AppError(
      "Invalid " + provider.name + " repository path",
      400,
      "GIT_REPOSITORY_INVALID",
    );
  const path = location.namespace + "/" + ref.name;
  // A moved project or a stale alias must not silently retarget a workspace grant.
  if (
    upstream &&
    (typeof upstream.path !== "string" ||
      typeof upstream.name !== "string" ||
      upstream.path.toLowerCase() !== path.toLowerCase() ||
      upstream.name.toLowerCase() !== ref.name.toLowerCase())
  )
    throw new AppError(
      provider.name + " returned a different repository.",
      502,
      provider.id.toUpperCase() + "_RESPONSE_INVALID",
    );
  return {
    ...location,
    path,
    web: gitRepositoryUrl(provider.id, ref.namespace, ref.name)!.slice(0, -4),
  };
}

/** Only an upstream namespace can be qualified. Never interpret a server-supplied owner as an instance selector. */
export function instanceRef(
  provider: GitProviderDefinition,
  origin: string,
  namespace: string,
  name: string,
) {
  if (!isGitRepositoryPath(provider, namespace, name))
    throw new AppError("Invalid upstream repository path", 400);
  return {
    provider: provider.id,
    namespace: gitInstanceNamespace(provider, origin, namespace),
    name,
  };
}

export function isInstanceStatus(error: unknown, ...statuses: number[]) {
  return error instanceof AppError && statuses.includes(error.statusCode);
}
export function isInstanceCredentialError(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    (isInstanceStatus(error, 401, 403) ||
      error.code === "CONNECTION_RECONNECT_REQUIRED" ||
      error.code === "GITLAB_CLI_UNAVAILABLE")
  );
}
export async function instanceCredentials(
  provider: GitProviderDefinition,
  org: string,
  origin?: string,
  allowHostCli = true,
) {
  const { listProviderCredentials } = await import("../credentials/credential.service");
  const selector =
    origin === GITLAB_PROVIDER.webBaseUrl && provider.id === GITLAB_PROVIDER.id ? null : origin;
  const credentials = await listProviderCredentials(org, provider.id, { selector });
  const connections: InstanceConnection[] = [];
  let failure: unknown;
  for (const row of credentials) {
    const target = row.selector ?? provider.webBaseUrl;
    try {
      if (
        row.publicFields.authorization === "host-cli" ||
        row.publicFields.authorization === "oauth"
      ) {
        if (provider.id !== GITLAB_PROVIDER.id || target !== GITLAB_PROVIDER.webBaseUrl) continue;
        if (row.publicFields.authorization === "host-cli") {
          if (!allowHostCli) continue;
          const { resolveGlabToken } = await import("../gitlab/cli");
          connections.push({
            origin: target,
            token: await resolveGlabToken(row.secrets.glabUserId),
            source: "cli",
          });
        } else {
          const { getConnectionAccess } = await import("../credentials/connection-authorization");
          const { secrets } = await getConnectionAccess(
            org,
            row.id,
            (id): id is "gitlab" => id === "gitlab",
          );
          connections.push({ origin: target, token: secrets.apiToken, source: "token" });
        }
      } else if (row.secrets.apiToken)
        connections.push({ origin: target, token: row.secrets.apiToken, source: "token" });
    } catch (error) {
      // diagnostics-ignore: other connected accounts may still be usable.
      if (!failure || isInstanceCredentialError(failure)) failure = error;
    }
  }
  if (!connections.length && failure) throw failure;
  return connections;
}

export async function withInstanceConnection<T>(
  provider: GitProviderDefinition,
  org: string,
  origin: string,
  run: (request: InstanceRequest, connection: InstanceConnection) => Promise<T>,
  options: { allowHostCli?: boolean; anonymous?: boolean } = {},
) {
  const connections = await instanceCredentials(provider, org, origin, options.allowHostCli);
  for (const connection of connections) {
    try {
      return await run(instanceRequest(provider, connection), connection);
    } catch (error) {
      if (!isInstanceStatus(error, 401, 403, 404)) throw error;
    }
  }
  if (options.anonymous && (connections.length || origin === provider.webBaseUrl)) {
    const connection = { origin, source: "token" } as const;
    return run(instanceRequest(provider, connection), connection);
  }
  throw new AppError(
    `Connect a ${provider.name} account with access to this repository on ${origin}.`,
    403,
    provider.id.toUpperCase() + "_CONNECTION_REQUIRED",
  );
}

/** Some instances cap page sizes below the requested limit. */
export async function allPages<T>(
  read: (page: string) => Promise<T[]>,
  { untilEmpty = false } = {},
) {
  const result: T[] = [];
  for (let page = 1; page <= 100; page++) {
    const rows = await read(String(page));
    if (!Array.isArray(rows)) throw new AppError("Invalid repository listing.", 502);
    result.push(...rows);
    if (!rows.length || (!untilEmpty && rows.length < 100)) return result;
  }
  throw new AppError("Repository listing exceeded the page limit.", 422);
}
