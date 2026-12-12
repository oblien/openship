import {
  AppError,
  gitInstanceLocation,
  gitProviderSettingsHref,
  parseGitRepositoryUrl,
} from "@repo/core";
import type { GitRepositorySummary } from "@repo/contracts";
import type { GitCloneOptions, BuildGitCredential } from "./clone-types";
import type { GitProvider } from "./types";
import type { GitProviderConnections } from "./capabilities";
import { createGitAccess } from "./access";
import {
  instanceProject,
  instanceCredentials,
  instanceRequest,
  isInstanceCredentialError,
  isInstanceStatus,
} from "./instance-client";
import {
  bindInstanceRepository,
  connectRepository,
  type InstanceProtocol,
} from "./instance-repository";

export function createInstanceProvider(protocol: InstanceProtocol): GitProvider {
  const { definition } = protocol;
  const { id, name } = definition;
  const access = createGitAccess(definition.grantTypes);
  const code = id.toUpperCase() + "_CONNECTION_REQUIRED";
  async function publicCallback() {
    const { isLocalUrl, sharedWebhookUrl } = await import("../../lib/public-url");
    return !isLocalUrl(sharedWebhookUrl(id));
  }
  const strategy: GitProviderConnections["strategy"] = async (project) =>
    project?.webhookDomain ? "domain" : (await publicCallback()) ? "repo" : "none";
  const connectionError = () =>
    new AppError(
      `Connect a ${name} account or access token with permission to read this repository.`,
      403,
      code,
    );

  const listRepositories: GitProvider["listRepositories"] = async (ctx, namespace) => {
    if (!ctx.organizationId) return null;
    const location = namespace ? gitInstanceLocation(definition, namespace) : undefined;
    // An invalid instance selector must never fall back to querying every connection.
    if (location === null) return [];
    const tokens = await instanceCredentials(
      definition,
      ctx.organizationId,
      location?.origin,
    ).catch((error: unknown) => {
      if (isInstanceCredentialError(error))
        throw new AppError(error.message, error.statusCode, "GIT_CONNECTION_REQUIRED");
      throw error;
    });
    if (!tokens.length) return null;
    const projects = new Map<string, GitRepositorySummary>();
    let accepted = false;
    let failure: unknown;
    for (const connection of tokens) {
      try {
        const rows = await protocol.list(instanceRequest(definition, connection), connection);
        accepted = true;
        for (const row of rows) {
          if (namespace && row.owner.toLowerCase() !== namespace.toLowerCase()) continue;
          if (connection.source === "token" || !projects.has(row.full_name))
            projects.set(row.full_name, row);
        }
      } catch (error) {
        // diagnostics-ignore: try independent connections and propagate the failure if none succeeds.
        if (!isInstanceStatus(error, 401, 403)) failure ??= error;
      }
    }
    if (!accepted && failure) throw failure;
    if (!accepted) return null;
    return access.filterAllowedRepos(ctx, [...projects.values()], (r) => ({
      owner: r.owner,
      repo: r.name,
    }));
  };

  async function resolveClone({
    ctx,
    owner,
    repo,
    repoUrl,
    buildStrategy,
    allowApiHostFallback,
  }: Pick<
    GitCloneOptions,
    "ctx" | "owner" | "repo" | "repoUrl" | "buildStrategy" | "allowApiHostFallback"
  >): Promise<BuildGitCredential> {
    if (!owner || !repo) return {};
    const ref = { provider: id, namespace: owner, name: repo };
    const { origin, web } = instanceProject(definition, ref);
    const expected = web + ".git";
    if (
      !ctx.organizationId ||
      (repoUrl && repoUrl !== expected && repoUrl !== expected.slice(0, -4))
    )
      throw new AppError(
        name + " clone origin does not match the project.",
        400,
        "GIT_CLONE_ORIGIN_INVALID",
      );
    if (!(await access.canUse(ctx, { owner, repo }, "read")))
      throw new AppError(name + " repository access denied", 403);
    const allowHostCli = buildStrategy === "local" || allowApiHostFallback === true;
    let connection;
    try {
      connection = await connectRepository(protocol, ctx.organizationId, ref, origin, allowHostCli);
    } catch (error) {
      if (!allowHostCli && isInstanceStatus(error, 401, 403, 404))
        throw new AppError(
          `Add a workspace ${name} access token for a private clone on the build server.`,
          403,
          code,
        );
      throw error;
    }
    const { info, token, source } = connection;
    // Self-managed instances can require sign-in for public repositories too.
    if (!info.private && (!token || origin === definition.webBaseUrl)) return { anonymous: true };
    if (!token) throw connectionError();
    return {
      token,
      tokenRepositories: [ref.name],
      ...(protocol.cloneUsername && {
        tokenIdentity: { username: await protocol.cloneUsername(connection.request), repoUrl: expected },
      }),
      ...(allowApiHostFallback && source === "cli" ? { apiHostFallback: true } : {}),
    };
  }

  return {
    id,
    name,
    grantTypes: definition.grantTypes,
    preferTargetClone: false,
    access,
    listRepositories,
    repository: (ctx, ref) => bindInstanceRepository(protocol, access, ctx, ref),
    async grantResources(ctx, kind, namespace) {
      const rows = (await listRepositories(ctx, namespace)) ?? [];
      if (kind === "namespace")
        return [...new Set(rows.map((r) => r.owner))].map((owner) => ({
          id: owner,
          label: owner,
          meta: { type: "group" },
        }));
      return rows.map((r) => ({
        id: r.full_name,
        label: r.full_name,
        meta: { visibility: r.visibility },
      }));
    },
    errors: {
      status: (e) => (e instanceof AppError ? e.statusCode : undefined),
      isMissingFile: (e) => isInstanceStatus(e, 404),
      isTransient: (e) =>
        e instanceof TypeError ||
        (e instanceof AppError && (e.statusCode === 429 || e.statusCode >= 500)),
      isCredentialFailure: isInstanceCredentialError,
      credentialError: connectionError,
    },
    connections: {
      strategy,
      domainWebhookUrl: async (hostname, scheme) =>
        (await import("../../lib/public-url")).domainWebhookUrl(hostname, scheme, id),
      async strategies(ctx, project) {
        return {
          current: await strategy(project, ctx.organizationId),
          available: (await publicCallback()) ? ["domain", "repo"] : ["domain"],
        };
      },
      async installation() {
        return null;
      },
      async managesInstallations() {
        return false;
      },
      async installUrl() {
        return { url: gitProviderSettingsHref(id) };
      },
    },
    async cloneUrl(_org, ref) {
      return instanceProject(definition, ref).web + ".git";
    },
    resolveCloneCredentials: resolveClone,
    async buildCheckout(options) {
      if (!/^[a-f0-9]{40}$/i.test(options.commit))
        throw new AppError(`Select a full ${name} commit SHA.`, 400);
      const { web } = instanceProject(definition, { provider: id, namespace: options.owner, name: options.repo });
      const { token, tokenIdentity, anonymous } = await resolveClone({ ...options, buildStrategy: "server" });
      if (!token && !anonymous) throw connectionError();
      return {
        method: "git", url: web + ".git", commit: options.commit,
        ...(token && { auth: { username: tokenIdentity?.username ?? "oauth2", token } }),
      };
    },
    preflight: {
      async isPublicRepository(url, owner, repo) {
        const parsed = url && parseGitRepositoryUrl(url);
        if (parsed && parsed.provider !== id) return false;
        const namespace = owner ?? (parsed && parsed.owner),
          name = repo ?? (parsed && parsed.repo);
        if (!namespace || !name) return false;
        try {
          const ref = { provider: id, namespace, name };
          const { origin, web } = instanceProject(definition, ref);
          // Custom instances require a workspace connection, resolved during authenticated preflight.
          if (origin !== definition.webBaseUrl || (url && url !== web && url !== web + ".git"))
            return false;
          return !(
            await protocol.info(instanceRequest(definition, { origin, source: "token" }), ref)
          ).private;
        } catch {
          /* diagnostics-ignore: an anonymous lookup cannot establish public visibility. */ return false;
        }
      },
      async checks(input) {
        if (!input.ctx || !input.namespace || !input.name || !input.remoteCredential) return [];
        const base = { id: id + "-repository", label: name + " repository access" };
        try {
          const { env } = await import("../../config/env");
          const grant = await resolveClone({
            ctx: input.ctx,
            owner: input.namespace,
            repo: input.name,
            buildStrategy: "server",
            allowApiHostFallback: !env.CLOUD_MODE && input.dockerClonesOnTarget,
          });
          if (grant.token && !grant.apiHostFallback && input.clonesOnRemote)
            return [
              {
                ...base,
                status: "warn",
                message: `The build host will use the workspace’s ${name} token. Use a token scoped to this repository.`,
              },
            ];
          return [{ ...base, status: "pass" }];
        } catch (error) {
          /* diagnostics-ignore: preflight exposes the remediation, never a credential or upstream body. */ return [
            {
              ...base,
              status: "fail",
              code,
              message:
                error instanceof AppError && error.code === code
                  ? error.message
                  : connectionError().message,
            },
          ];
        }
      },
    },
  };
}
