import { buildServers, buildServerStatus, designateBuildServer, registerBuildServer, removeBuildServer, updateBuildBudget } from "./build-server.operations";
import { invalidateRemovedServer } from "../../lib/server-cache";
import { serverSecurityResources } from "./server-security.operations";
import { assertManagementAccess } from "../billing/management.service";
import { dedicatedMailInstallerBinding } from "../managed-mail/installer-binding";
import { verifyCustomerSshConnection } from "../../lib/customer-ssh";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import {
  networkCollection,
  computeClusterCollection,
  infrastructureResources,
} from "./infrastructure-resources.operations";
/**
 * Shared server operations — retained CRUD, teardown, execution and audit.
 *
 * Called only through the shared server authorization and contract boundary.
 */

import type { ExecutionContext } from "../../../context";
import type { ServerDependencies } from "../../../servers";
import {
  OperationError,
  type CreateServerInput,
  type SshServerInput,
  type UpdateServerInput,
  type ServerOperations,
  type CloudWorkspaceSummary,
} from "@repo/contracts";
import { repos } from "@repo/db";
import { env } from "../../config";
import { requireCloudWorkspace } from "../../lib/cloud-workspace-scope";
import * as managed from "../cloud-workspaces/cloud-workspace.service";
import { diagnoseServerConnection, withServerExecution } from "../../lib/server-execution";
import { managedServerCollection, serverLifecycleResources } from "./server-lifecycle.operations";
import { serverFirewall } from "./server-firewall";
import { serverNetworkSettings } from "./server-network-settings.operations";
import { serverSwarmResources } from "./server-swarm.operations";
import { serverManagedControls } from "./server-managed.operations";
import { hostControlDisabled } from "@repo/adapters";
import { AppError, normalizeSshTransport, safeErrorMessage, type HostCapacity } from "@repo/core";
import { invalidateOpenRestyPaths } from "../../lib/openresty-paths";
import { getHostCapacity, invalidateHostCapacity } from "../../lib/host-capacity";
import { sshManager } from "../../lib/ssh-manager";
import { validateSshConnectionOptions } from "../../lib/ssh-validation";
import { resolvesToLocalHost } from "../../lib/self-host";
import { boxOwningOrgId } from "../../lib/box-org";
import { assertOperatorSshAccess } from "../../lib/operator-ssh-access";
import { ensureLocalServer, localServerHostChannel } from "../../lib/startup/self-server";
import { encryptSecretField } from "../../lib/credential-encryption";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { readableServers, assertServerExecution, assertNativeSshSettings, assertDeploymentServer } from "./server-access";
import {
  serverContainerCollection,
  serverContainerResources,
  serverContainerStreams,
} from "./server-containers.operations";
import { primeGeo } from "../../lib/geo-ip";
import { serializeServer, supportsBuildCacheBudget } from "./server-view";
import { execOnHost } from "../../lib/agent-exec";
import { serverMaintenanceResources } from "./server-maintenance.operations";
import { serverCheckResources, testConnection } from "./server-check.operations";
import { serverInstallationDependencies } from "./server-install.operations";
import { serverGitHubResources } from "../github/server-github.operations";
import { serverTunnelResources } from "./tunnels.operations";
import { serverClusterCollection, serverClusterResources } from "./server-cluster.operations";
import { managedNetworkCollection } from "./managed-network.operations";
import { networkPreparationCollection } from "./network-preparation.operations";
import { networkSetupMemberCollection } from "./network-setup-member.operations";
import { networkSetupStreams } from "./network-setup.events";
import { clusterRuntimeCollection } from "./cluster-runtime.operations";
import { clusterStorageCollection } from "./cluster-storage.operations";
import { withServerInventoryLock } from "../../lib/server-inventory-lock";
import { authorization } from "../../lib/authorization";
import { mergeCloudServerInventory } from "../../lib/cloud/server-inventory";

/** GET /servers - list servers in the caller's active organization. */
/** A dead box must not stall the whole server list: the GPU annotation is the least important thing on it. */
const CAPACITY_PROBE_TIMEOUT_MS = 4000;

/**
 * Daemon-reported capacity for one server, or `null` when it could not be read in time. Never throws:
 * the probe is an annotation, so a failure degrades to "unknown", not to a 500. Cached 5 minutes by
 * getHostCapacity; `localFallback: false` so an unreachable remote is never described by THIS
 * machine's hardware (the reason `getTrustedHostCapacity` exists).
 */
async function probeServerCapacity(serverId: string, organizationId: string): Promise<HostCapacity | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CAPACITY_PROBE_TIMEOUT_MS);
  });
  const probe = getHostCapacity(serverId, organizationId, { localFallback: false }).catch(
    (diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations");
      return null;
    },
  );
  try {
    const got = await Promise.race([probe, timeout]);
    return got && got.source === "docker" ? got : null;
  } finally {
    clearTimeout(timer);
  }
}

async function listServers(ctx: ExecutionContext, live = true) {

  // Org-scoped: only the caller's org's servers.
  // Self-heal: "this box is a deploy target" is an invariant about the MACHINE, so
  // materialize it on read instead of trusting whichever install branch ran (that
  // trust is why a free-domain install listed no servers). Idempotent, single-flight
  // and a no-op — one findLocal — once the row exists.
  if (!env.CLOUD_MODE) await ensureLocalServer().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return null; });
  const rows = await repos.server.listByOrganization(ctx.organizationId, true);
  // Host control off (`openship up --no-host-control`): this box is not a deploy
  // target and every host operation refuses, so the local row is hidden rather
  // than listed-but-dead. Enforced by createHostExecutor throwing — this only
  // stops the UI from offering something the API will reject.
  const all = await readableServers(ctx, rows.filter(s => !s.isLocal || (!env.CLOUD_MODE && !hostControlDisabled())));
  await primeGeo();
  // Projects currently deployed to each server (active deployment → meta.serverId).
  const projectCounts = await repos.project
    .countActiveByServer(ctx.organizationId)
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return ({}) as Record<string, number>; });
  // The local row's container→host channel, as an ANNOTATION (#509). Never a filter:
  // ordinary container deploys run over the mounted Docker socket and survive a dead
  // channel, so hiding the row would break them — only `hostControlDisabled()` above
  // withholds it. Null for a remote row, and null when the diagnosis itself fails.
  const channels = await Promise.all(
    // `.catch` at the call site as well as inside: one rejected probe must not 500 the
    // whole list. An annotation that can break the page it annotates is a gate.
    all.map((s) => (s.isLocal ? localServerHostChannel(s.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return null; }) : null)),
  );
  const bindings = new Map((await repos.computeDestination.boundServers(ctx.organizationId)).map(row => [row.serverId, row]));
  const local = await Promise.all(all.map(async (s, i) => {
    const cloud = s.workspaceId ? await managed.summary(await requireCloudWorkspace(ctx.organizationId, s.workspaceId), live) : null;
    const capacity = s.workspaceId ? null : await probeServerCapacity(s.id, ctx.organizationId);
    return { ...serializeServer(s, cloud, capacity, bindings.get(s.id))!, projectCount: cloud?.projectCount ?? projectCounts[s.id] ?? 0, hostChannel: channels[i] ?? null };
  }));
  return mergeCloudServerInventory(ctx, local);
}


/** GET /servers/:id - get a single server. */
async function getServer(ctx: ExecutionContext, id: string) {

  // Primary gate: permission resolver (404 on deny, IDOR-safe).
  // Org-scoped: out-of-org server ids 404 indistinguishably from missing.
  const server = await repos.server.getInOrganization(id, ctx.organizationId);
  if (!server) return failServer({ error: "Server not found" }, 404);
  if (env.CLOUD_MODE && server.isLocal) return failServer({ error: "Server not found" }, 404);
  const cloud = server.workspaceId ? await managed.get(ctx, server.workspaceId) : null;

  await primeGeo();
  // Same name, same source, same meaning as the list's `projectCount` — the detail
  // view decides "is an absent edge an issue or an offer" and "how many workloads
  // does Remove server take with it" from it, and a second field name would let
  // those disagree with the fleet view. The removal confirm itemises the same set
  // via GET /servers/:id/deletion-preview, which shares one binding expression
  // with this count (repos.project.boundServerId) so the chip and the list cannot
  // report different numbers.
  const projectCounts = await repos.project
    .countActiveByServer(ctx.organizationId)
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return ({}) as Record<string, number>; });
  const routedCounts = await repos.project.countActiveByServer(ctx.organizationId, { withRoutes: true })
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return null; });
  return {
    ...withBuildCacheBudgetCapability(
      serializeServer(server, cloud, server.workspaceId ? null : await probeServerCapacity(server.id, ctx.organizationId),
        await repos.computeDestination.forServer(ctx.organizationId, id)),
      await canSetBuildCacheBudget(ctx, server),
    ),
    projectCount: cloud?.projectCount ?? projectCounts[id] ?? 0,
    ...(routedCounts ? { edgeRequired: (routedCounts[id] ?? 0) > 0 } : {}),
    hostChannel: server.isLocal ? await localServerHostChannel(server.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return null; }) : null,
  };
}

/**
 * GET /servers/:id/reachability - lightweight liveness probe for the list view.
 * Reuses sshManager.diagnoseReachability (already-connected → instant true, else a
 * short TCP probe behind the circuit breaker). Never throws — an unreachable
 * host or transient failure is just `{ reachable: false }`.
 *
 * Carries the REASON too: `target` is the address we actually dial, which for THIS
 * box is the container→host SSH bridge and not the row's display `sshHost`. Without
 * it the UI could only name `127.0.0.1` and sent operators to check a port that is
 * supposed to be closed, on the wrong machine (#490).
 */
async function probeReachability(ctx: ExecutionContext, id: string) {

  const server = await repos.server.getInOrganization(id, ctx.organizationId);
  if (!server) return failServer({ error: "Server not found" }, 404);
  if (env.CLOUD_MODE && server.isLocal) return failServer({ error: "Server not found" }, 404);
  const d = await diagnoseServerConnection(ctx.organizationId, server);
  return {
    reachable: d.reachable,
    code: d.code,
    target: d.target ?? null,
    port: d.port ?? null,
    hint: d.hint ?? null,
    rule: d.rule ?? null,
    channel: d.channel ?? null,
  };
}

/** POST /servers - create a new server */
async function createServer(ctx: ExecutionContext, body: CreateServerInput) {
  if ("purpose" in body && body.purpose === "build_only") return registerBuildServer(ctx, body);
  if ("oblienCredentialId" in body) {
    const { requireOrganizationAdmin } = await import("../../lib/organization-authorization");
    await requireOrganizationAdmin(ctx);
    const { inspectOblienVm } = await import("../../lib/connected-oblien-vm");
    return withServerInventoryLock(ctx.organizationId, async () => {
      await authorization.authorize(ctx, { resourceType: "server", resourceId: "*", action: "write" });
      // Concurrent retries must see the first attachment before opening another runtime.
      const existing = await repos.server.getByOblienCredential(ctx.organizationId, body.oblienCredentialId);
      if (existing) return serializeServer(existing);
      const vm = await inspectOblienVm(ctx.organizationId, body.oblienCredentialId);
      const server = await repos.server.attachOblienVm(ctx.organizationId, ctx.userId, body.oblienCredentialId, vm.id, vm.name || vm.id);
      audit.recordAsync(operationAuditContext(ctx), { eventType: "server.added", resourceType: "server", resourceId: server.id, after: { vmId: vm.id } });
      return serializeServer(server);
    });
  }
  if (!env.CLOUD_MODE) {
    if (!body.sshHostFingerprint) return createConnectedServer(ctx, body);
    const { hostKey } = await verifyCustomerSshConnection(body, "deployment", body.sshHostFingerprint);
    return createConnectedServer(ctx, body, hostKey);
  }
  return withServerInventoryLock(ctx.organizationId, async () => {
    await assertManagementAccess(ctx.organizationId);
    const { settings, hostKey } = await verifyCustomerSshConnection(body, "deployment", body.sshHostFingerprint);
    return createConnectedServer(ctx, { ...body, ...settings, purpose: "deployment" }, hostKey);
  });
}

async function createConnectedServer(ctx: ExecutionContext, body: SshServerInput, sshHostKey?: string) {

  const host = (body.sshHost as string)?.trim();
  if (body.sourceMachine) {
    const { verifyDiscoveredHost } = await import("../compute/destinations");
    await verifyDiscoveredHost(ctx, body.sourceMachine, host);
  }
  if (!host) return failServer({ error: "SSH host is required" }, 400);
  validateSshConnectionOptions({ ...body, sshHost: host });

  // Adding THIS host as a server (loopback / the box's own SERVER_IP on a
  // server-host) must NOT create a plain SSH row — deploys/probes would dial the
  // API's own loopback (the container's, when compose-deployed) where there is no
  // sshd → the "Can't reach 127.0.0.1" failure.
  if (
    !env.CLOUD_MODE && resolvesToLocalHost({
      sshHost: host,
      sshPort: body.sshPort,
      sshJumpHost: body.sshJumpHost,
      sshTransport: body.sshTransport,
    })
  ) {
    // Only the box-owning org may register the local host — running on it is
    // code execution on the control plane (host executor + mounted docker socket,
    // DooD ≈ root). A teammate's org (any member can POST /servers) is refused so
    // it can't mint itself a host-root deploy target.
    if (ctx.organizationId !== (await boxOwningOrgId())) {
      return failServer(
        { error: "The local host can't be added as a server in this workspace." },
        400,
      );
    }
    // Adopt the canonical isLocal "This Server" row (create it if nothing has yet)
    // so the box is a first-class, working deploy target with the right transport —
    // never a duplicate loopback SSH row. Through the ONE registration primitive,
    // so this can't race the boot hook / an install call into a second row.
    const local = await ensureLocalServer({ name: body.name?.trim(), sshHost: host });
    if (!local) {
      // Only reachable with host control off (`--no-host-control`): every host
      // operation refuses and listServers hides the row, so creating one would hand
      // back a server that cannot work. Say so instead.
      return failServer(
        {
          error:
            "Host control is disabled on this instance, so the local host can't be a deploy target.",
        },
        400,
      );
    }
    audit.recordAsync(operationAuditContext(ctx), {
      eventType: "server.added",
      resourceType: "server",
      resourceId: local.id,
      after: { name: local.name, sshHost: local.sshHost, isLocal: local.isLocal },
    });
    return serializeServer(local);
  }

  assertNativeSshSettings(body);
  await assertOperatorSshAccess(body, ctx.organizationId);
  const registration = {
    ...(body.sshHostFingerprint && { id: crypto.randomUUID() }),
    organizationId: ctx.organizationId,
    sshHostKey,
    sourceMachine: body.sourceMachine,
    name: body.name?.trim() || null,
    sshHost: host,
    sshPort: body.sshPort ?? 22,
    sshUser: body.sshUser?.trim() || "root",
    sshAuthMethod: body.sshAuthMethod || null,
    // Encrypted at rest with AES-256-GCM (key derived from BETTER_AUTH_SECRET).
    // Decrypted only inside `buildSshConfig` when the ssh2 client needs it.
    sshPassword: encryptSecretField(body.sshPassword),
    sshKeyPath: body.sshKeyPath || null,
    sshPrivateKey: encryptSecretField(body.sshPrivateKey),
    sshKeyPassphrase: encryptSecretField(body.sshKeyPassphrase),
    sshJumpHost: body.sshJumpHost?.trim() || null,
    sshTransport: normalizeSshTransport(body.sshTransport),
    sshArgs: body.sshArgs?.trim() || null,
  };
  const mailInstallerBinding = body.sshHostFingerprint && dedicatedMailInstallerBinding(ctx, registration);
  const server = await repos.server.create({ ...registration, mailInstallerBinding });

  sshManager.invalidate(server.id);
  await invalidateOpenRestyPaths(server.id);
  // createServer upserts, so this id may now point at DIFFERENT hardware —
  // re-probe rather than validate resource limits against the old box's specs.
  await invalidateHostCapacity(ctx.organizationId, server.id).catch((err: unknown) =>
    errorDiagnostics.error("platform/engine/modules/system/server.operations", "[server.create] capacity cache cleanup failed:", err),
  );

  // Names + non-secret connection details only. SSH passwords & key
  // passphrases are encrypted at rest; never include them in the audit.
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server.added",
    resourceType: "server",
    resourceId: server.id,
    after: {
      name: server.name,
      sshHost: server.sshHost,
      sshPort: server.sshPort,
      sshUser: server.sshUser,
      sshAuthMethod: server.sshAuthMethod,
      sshJumpHost: server.sshJumpHost,
      sshTransport: server.sshTransport,
      ...(mailInstallerBinding && { dedicatedMailEnrolled: true }),
    },
  });

  return serializeServer(server);
}

/** PATCH /servers/:id - update a server */
/**
 * Everything on a server row that describes HOW to dial it — i.e. everything an isLocal
 * row does not use. Listed once so a new credential field can't quietly become writable
 * on the one row where writing it means nothing.
 */
const LOCAL_ROW_READONLY_FIELDS = [
  "sshHost",
  "sshPort",
  "sshUser",
  "sshAuthMethod",
  "sshPassword",
  "sshKeyPath",
  "sshPrivateKey",
  "sshKeyPassphrase",
  "sshJumpHost",
  "sshTransport",
  "sshArgs",
] as const;

async function updateServer(ctx: ExecutionContext, id: string, body: UpdateServerInput) {

  // Primary gate: permission resolver. Updating server config is a write.
  // Org-scoped: refuse to update a server outside the caller's org.
  const existing = await repos.server.getInOrganization(id, ctx.organizationId, true);
  if (existing?.purpose === "build_only") return updateBuildBudget(ctx, id, body);
  if (!existing) return failServer({ error: "Server not found" }, 404);
  if (existing.oblienCredentialId) {
    if (!body.name?.trim() || Object.keys(body).some(key => key !== "name"))
      throw new AppError("Only the display name can be changed for an Oblien connection.", 400, "OBLIEN_CONNECTION_IMMUTABLE");
    const updated = await repos.server.update(id, { name: body.name.trim() });
    audit.recordAsync(operationAuditContext(ctx), { eventType: "server:write", resourceType: "server", resourceId: id, after: { name: body.name.trim() } });
    return serializeServer(updated);
  }
  const destination = await repos.computeDestination.forServer(ctx.organizationId, id);
  if (destination && Object.keys(body).some(key => key.startsWith("ssh")))
    throw new AppError("The cloud provider manages this server’s connection.", 409, "COMPUTE_CONNECTION_IMMUTABLE");
  if (body.sshHostFingerprint && (!body.sshPassword || body.sshAuthMethod !== "password" ||
      Object.keys(body).some(field => !["name", "sshHost", "sshUser", "sshPort", "sshAuthMethod", "sshPassword", "sshHostFingerprint"].includes(field)) ||
      (body.name !== undefined && body.name !== existing.name) || existing.isLocal || existing.workspaceId ||
      existing.sshHostKey !== body.sshHostFingerprint || existing.sshHost !== body.sshHost ||
      existing.sshUser !== body.sshUser || existing.sshPort !== body.sshPort ||
      existing.sshAuthMethod !== body.sshAuthMethod || existing.sshJumpHost ||
      (existing.sshTransport && existing.sshTransport !== "direct")))
    throw new AppError("The registered SSH destination or its fingerprint changed.", 409);
  if (existing.workspaceId) {
    if (Object.keys(body).some(key => key !== "name") || !body.name?.trim())
      return failServer({ error: "Managed server connections are configured by Openship Cloud. Only the name can be edited.", code: "MANAGED_SERVER_CONNECTION" }, 400);
    const cloud = await managed.rename(ctx, existing.workspaceId, { name: body.name });
    audit.recordAsync(operationAuditContext(ctx), { eventType: "server:write", resourceType: "server", resourceId: id, after: { name: cloud.name } });
    return serializeServer({ ...existing, name: cloud.name }, cloud);
  }
  if (env.CLOUD_MODE) await assertServerExecution(existing);
  if (body.buildCacheBudgetBytes !== undefined) {
    // The local row builds through the host daemon's native cache and migration sources never
    // build, so a stored budget would change nothing there.
    if (!supportsBuildCacheBudget(existing))
      return failServer(
        {
          error: "Build-cache budgets apply to remote deployment servers, whose builds use managed BuildKit caches.",
          code: "BUILD_CACHE_BUDGET_UNSUPPORTED",
        },
        400,
      );
    // A large budget lets build caches hold most of the disk, so it needs host-level access.
    await authorization.authorize(ctx, { resourceType: "server", resourceId: id, action: "admin" });
  }

  assertDeploymentServer(existing);

  // #527: an isLocal row's ssh* fields are DISPLAY-ONLY. Every operation on this box goes
  // through the container→host channel, whose credentials come from OPENSHIP_HOST_SSH_*
  // and never from this row (see lib/startup/self-server.ts). Accepting them stored a
  // credential nothing reads, displayed it back as though it were in use, and let
  // `ensureLocalServer`'s reconcile silently revert ssh_user on the next `GET /servers`.
  //
  // That combination is most of what #527 cost its reporter: told their credentials were
  // rejected, they came here, entered a username and key, watched it change nothing, and
  // tried three more key paths. Refusing with the reason is the only answer that ends
  // that loop. `name` stays editable — renaming this row is meaningful and harmless.
  if (existing.isLocal) {
    const attempted = LOCAL_ROW_READONLY_FIELDS.filter((f) => body[f] !== undefined);
    if (attempted.length > 0) {
      return failServer(
        {
          error:
            "This row is the machine Openship runs on, so its SSH details are display-only " +
            "— the connection to this host uses the channel key provisioned by " +
            "`openship up`, not credentials stored here. Re-run `openship up` to change it.",
          fields: attempted,
        },
        400,
      );
    }
  }

  if (LOCAL_ROW_READONLY_FIELDS.some((field) => body[field] !== undefined)) {
    assertNativeSshSettings({ ...existing, ...body });
    await assertOperatorSshAccess({ ...existing, ...body }, ctx.organizationId);
  }
  if (LOCAL_ROW_READONLY_FIELDS.some((field) => body[field] !== undefined))
    validateSshConnectionOptions({
      ...existing,
      ...body,
      sshHost: body.sshHost?.trim() || existing.sshHost,
    });

  const patch: Record<string, unknown> = {};
  if ((env.CLOUD_MODE || existing.sshHostKey) && LOCAL_ROW_READONLY_FIELDS.some(field => body[field] !== undefined)) {
    const connection = { ...existing, ...body, sshHost: body.sshHost?.trim() || existing.sshHost! };
    const changedDestination = body.sshHost !== undefined && body.sshHost !== existing.sshHost || body.sshPort !== undefined && body.sshPort !== existing.sshPort;
    if (changedDestination && existing.sshHostKey && !env.CLOUD_MODE)
      throw new AppError("Register the new SSH destination with its host fingerprint.", 409);
    const { hostKey } = await verifyCustomerSshConnection(connection, "deployment", changedDestination ? undefined : existing.sshHostKey ?? undefined);
    patch.sshHostKey = hostKey;
  }

  if (body.name !== undefined) patch.name = body.name?.trim() || null;
  if (existing.sourceMachine && body.sshHost && body.sshHost.trim() !== existing.sshHost) patch.sourceMachine = null;
  if (body.sshHost !== undefined) patch.sshHost = body.sshHost?.trim() || existing.sshHost;
  if (body.sshPort !== undefined) patch.sshPort = body.sshPort ?? 22;
  if (body.sshUser !== undefined) patch.sshUser = body.sshUser?.trim() || "root";
  if (body.sshAuthMethod !== undefined) patch.sshAuthMethod = body.sshAuthMethod || null;
  // Sensitive fields are encrypted at rest; see lib/credential-encryption.
  if (body.sshPassword !== undefined) patch.sshPassword = encryptSecretField(body.sshPassword);
  if (body.sshKeyPath !== undefined) patch.sshKeyPath = body.sshKeyPath || null;
  if (body.sshPrivateKey !== undefined)
    patch.sshPrivateKey = encryptSecretField(body.sshPrivateKey);
  if (body.sshKeyPassphrase !== undefined)
    patch.sshKeyPassphrase = encryptSecretField(body.sshKeyPassphrase);
  if (body.sshJumpHost !== undefined) patch.sshJumpHost = body.sshJumpHost?.trim() || null;
  if (body.sshTransport !== undefined)
    patch.sshTransport = normalizeSshTransport(body.sshTransport);
  if (body.sshArgs !== undefined) patch.sshArgs = body.sshArgs?.trim() || null;
  // Manual GPU mark. Deliberately not a "connection" field (it is allowed on the local row too).
  if (body.gpuOverride !== undefined) patch.gpuOverride = body.gpuOverride;
  // Build-cache budget: metadata only; server support and admin access were checked above.
  if (body.buildCacheBudgetBytes !== undefined) patch.buildCacheBudgetBytes = body.buildCacheBudgetBytes;

  if (Object.keys(patch).length === 0) {
    return failServer({ error: "No fields to update" }, 400);
  }

  const updated = body.sshHostFingerprint
    ? await repos.server.renewPinnedSshPassword(existing, patch.sshPassword as string, dedicatedMailInstallerBinding(ctx, existing))
    : await repos.server.update(id, patch);
  if (!updated) return failServer({ error: "The registered SSH destination changed." }, 409);
  // Metadata-only edits must not terminate retained terminals, builds or deployments.
  if (body.sshHostFingerprint) {
    await sshManager.refreshStoredAuthentication(id);
  } else if (LOCAL_ROW_READONLY_FIELDS.some((field) => body[field] !== undefined)) {
    sshManager.invalidate(id);
    await invalidateOpenRestyPaths(id);
  }
  // Edited connection details can repoint this row at another machine (and a
  // resize changes the specs of the same one) — re-probe capacity either way.
  await invalidateHostCapacity(ctx.organizationId, id).catch((err: unknown) =>
    errorDiagnostics.error("platform/engine/modules/system/server.operations", "[server.update] capacity cache cleanup failed:", err),
  );

  // Audit only the fields the caller intended to touch. Skip secrets entirely.
  const auditAfter: Record<string, unknown> = {};
  if (body.gpuOverride !== undefined) auditAfter.gpuOverride = updated?.gpuOverride ?? null;
  if (body.buildCacheBudgetBytes !== undefined)
    auditAfter.buildCacheBudgetBytes = updated?.buildCacheBudgetBytes ?? null;
  if (body.name !== undefined) auditAfter.name = updated?.name ?? null;
  if (body.sshHost !== undefined) auditAfter.sshHost = updated?.sshHost ?? null;
  if (body.sshPort !== undefined) auditAfter.sshPort = updated?.sshPort ?? null;
  if (body.sshUser !== undefined) auditAfter.sshUser = updated?.sshUser ?? null;
  if (body.sshAuthMethod !== undefined) auditAfter.sshAuthMethod = updated?.sshAuthMethod ?? null;
  if (body.sshKeyPath !== undefined) auditAfter.sshKeyPath = updated?.sshKeyPath ?? null;
  if (body.sshJumpHost !== undefined) auditAfter.sshJumpHost = updated?.sshJumpHost ?? null;
  if (body.sshTransport !== undefined) auditAfter.sshTransport = updated?.sshTransport ?? "direct";
  if (body.sshArgs !== undefined) auditAfter.sshArgs = updated?.sshArgs ?? null;
  // Sentinels for credential rotation (no values).
  if (body.sshPassword !== undefined) auditAfter.sshPasswordChanged = true;
  if (updated.mailInstallerBinding && updated.mailInstallerBinding !== existing.mailInstallerBinding) auditAfter.dedicatedMailEnrolled = true;
  if (body.sshPrivateKey !== undefined) auditAfter.sshPrivateKeyChanged = true;
  if (body.sshKeyPassphrase !== undefined) auditAfter.sshKeyPassphraseChanged = true;

  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server.updated",
    resourceType: "server",
    resourceId: id,
    after: auditAfter,
  });

  // Re-read the probe (cache was just invalidated) so the response carries the GPU annotation the
  // client renders; without it a manual mark would flash "could not check this server".
  const capacity = updated?.workspaceId ? null : await probeServerCapacity(id, ctx.organizationId);
  return withBuildCacheBudgetCapability(
    serializeServer(updated, null, capacity, destination),
    updated ? await canSetBuildCacheBudget(ctx, updated) : false,
  );
}

/** Whether the caller may change this server's build-cache budget: supported server, admin. */
async function canSetBuildCacheBudget(
  ctx: ExecutionContext,
  server: NonNullable<Awaited<ReturnType<typeof repos.server.get>>>,
): Promise<boolean> {
  // The permission check also refuses read-only credentials for a non-read action.
  if (!supportsBuildCacheBudget(server)) return false;
  return authorization.checkPermissionOnResource(ctx, {
    resourceType: "server",
    resourceId: server.id,
    action: "admin",
  });
}

function withBuildCacheBudgetCapability<T extends { capabilities: object } | null>(
  view: T,
  allowed: boolean,
): T {
  if (!view) return view;
  return { ...view, capabilities: { ...view.capabilities, buildCacheBudget: allowed } };
}

/**
 * GET /servers/:id/deletion-preview - what "Remove server" is about to take.
 *
 * Read-only and cheap enough for modal open (every lookup is its own `.catch`, so
 * one dead sub-query degrades a line of the confirm instead of blanking it). Mirrors
 * GET /projects/:id/deletion-preview.
 *
 * This exists because the server row is not the blast radius. Every project bound to
 * the box goes with it, and the confirm has to name them BEFORE the operator commits:
 * their env vars are `ON DELETE CASCADE` and the on-server manifest is deliberately
 * secret-free, so "removed from Openship" is reversible in structure and permanently
 * lossy in secrets.
 */
async function serverDeletionPreview(ctx: ExecutionContext, id: string) {

  const server = await repos.server.getInOrganization(id, ctx.organizationId);
  if (!server) return failServer({ error: "Server not found" }, 404);
  if (server.workspaceId) return failServer({ error: "Delete this server through its Cloud workspace", code: "MANAGED_SERVER_LIFECYCLE_REQUIRED" }, 409);

  const [workloads, mail, tunnels, github, destinations] = await Promise.all([
    repos.project.listActiveByServer(ctx.organizationId, id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return []; }),
    repos.mailServer.get(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return undefined; }),
    repos.serverTunnel.listByServer(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return []; }),
    repos.serverGithubAuth.getByServer(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return undefined; }),
    // No by-server lookup exists on the backup repo and an org has few
    // destinations, so filter the org list rather than add a method for one line
    // of confirm copy.
    repos.backupDestination.listByOrganization(ctx.organizationId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/system/server.operations"); return []; }),
  ]);

  // Gates the "also destroy on the server" option: offering to stop containers on a
  // box that isn't answering would either hang the request or silently orphan every
  // resource. A failed diagnostic means we don't know whether the host is reachable.
  const diagnosis = server.isLocal ? null : await diagnoseServerConnection(ctx.organizationId, server);
  const reachable = !diagnosis ? true : diagnosis.code === "unknown" ? null : diagnosis.reachable;

  return {
    ok: true,
    preview: {
      serverId: server.id,
      serverName: server.name,
      sshHost: server.sshHost,
      isLocal: server.isLocal,
      workloads: workloads.map((w) => ({
        id: w.id,
        name: w.name,
        slug: w.slug,
        environmentName: w.environmentName,
        environmentSlug: w.environmentSlug,
        groupName: w.groupName,
        isApp: w.isApp,
        // The control plane can't be torn down (teardownProject refuses it), so the
        // modal has to mark it rather than promise its removal.
        isControlPlane: w.appTemplateId === "openship",
        // Deliberately no resolved status: there is no batch latest-status query and
        // getProjectStatus already derives live-vs-draft from this pointer alone.
        activeDeploymentId: w.activeDeploymentId,
      })),
      projectCount: workloads.filter((w) => !w.isApp).length,
      appCount: workloads.filter((w) => w.isApp).length,
      // Cascades of the server row itself, from real reads — the confirm must not
      // narrate a consequence the schema doesn't actually have.
      alsoRemoved: {
        mailConfigured: !!mail,
        tunnels: tunnels.length,
        githubRegistration: !!github,
      },
      alsoUnbound: {
        backupDestinations: destinations.filter((d) => d.serverId === id).length,
      },
      reachable,
    },
  };
}

/**
 * DELETE /servers/:id?destroyOnSource=true - remove a server and resolve its workloads.
 *
 * Removing the row alone used to leave every bound project pointing at a server that
 * no longer exists: `project.server_id` nulls out, but each read coalesces the active
 * deployment's `meta.serverId` snapshot, so the project still claims deployTarget
 * "server" and its next deploy dies in resolveOrgServer. So the fate of the workloads
 * is now explicit and always resolved:
 *
 *   default              → recordOnly teardown: the Openship rows go, the containers
 *                          keep running and stay re-importable from their manifest.
 *   ?destroyOnSource=true → full teardown: stopped, removed and volumes wiped.
 *
 * The server row is deleted LAST and only if every workload actually left the control
 * plane. A failure returns 409 with per-workload results and the server intact, which
 * is both retryable and what keeps orphan GC able to reclaim anything left behind —
 * `reclaimOrphan` resolves its platform from the server row, so deleting that row
 * while orphans exist strands them permanently.
 */
async function deleteServer(
  ctx: ExecutionContext,
  id: string,
  input: Parameters<ServerOperations["remove"]>[1] = {},
) {
  return withServerInventoryLock(ctx.organizationId, () => deleteServerUnderLock(ctx, id, input));
}

async function deleteServerUnderLock(
  ctx: ExecutionContext,
  id: string,
  input: NonNullable<Parameters<ServerOperations["remove"]>[1]>,
) {
  // A queued operation must recheck access after acquiring the shared lock.
  await authorization.authorize(ctx, { resourceType: "server", resourceId: id, action: "admin" });

  // Primary gate: deleting a server is admin-tier (destructive).
  // Org-scoped: refuse to delete a server outside the caller's org.
  const existing = await repos.server.getInOrganization(id, ctx.organizationId, true);
  if (existing?.purpose === "build_only") return removeBuildServer(ctx, existing, input.destroyOnSource);
  if (!existing) return failServer({ error: "Server not found" }, 404);
  assertDeploymentServer(existing);
  // Refuse the wrong lifecycle before touching projects, not at the final row
  // deletion after their teardown has already happened.
  if (await repos.computeDestination.forServer(ctx.organizationId, id))
    throw new AppError("Remove the machine through its compute destination.", 409, "COMPUTE_LIFECYCLE_REQUIRED");
  if (existing.workspaceId) throw new AppError("Manage this server through its Cloud workspace", 409, "MANAGED_SERVER_LIFECYCLE_REQUIRED");
  // The auto-registered host ("This Server") is not user-removable — it IS the
  // machine OpenShip runs on, and the boot reconcile would just recreate it.
  // Checked before any teardown so a refused removal never destroys a workload.
  if (existing.isLocal) {
    return failServer({ error: "This is the current host and can't be removed." }, 400);
  }

  if (await repos.ingress.byServer(id)) return failServer({
    error: "Disconnect this server’s Cloudflare Tunnel and finish its hostname cleanup before deleting the server.",
    code: "SERVER_INGRESS_CONNECTED",
  }, 409);
  const destroyOnSource = input.destroyOnSource === true;

  if (await repos.serverCluster.membership(id)) {
    return failServer(
      {
        error:
          "Detach this server in Networking before deleting it. Clear any cluster dependencies and finish pending network cleanup first.",
        code: "SERVER_IN_CLUSTER",
      },
      409,
    );
  }

  // Same coalesce the fleet chip and the preview use, so the set torn down here is
  // exactly the set the operator was shown.
  // A failed lookup is not an empty server. Keep the row if its workloads cannot be enumerated.
  const bound = await repos.project.listActiveByServer(ctx.organizationId, id);

  // Dynamic import: project-teardown pulls in the mail/webmail install service, and
  // a static edge from the system module to that graph is a cycle waiting to happen.
  const { teardownProject } = await import("../projects/project-teardown");

  const results: {
    id: string;
    name: string;
    ok: boolean;
    orphaned?: number;
    error?: string;
  }[] = [];

  for (const p of bound) {
    // The control plane is refused by teardownProject anyway; skipping it here keeps
    // the operator's report honest instead of listing a guaranteed failure.
    if (p.appTemplateId === "openship") {
      results.push({
        id: p.id,
        name: p.name,
        ok: false,
        error: "The Openship control plane can't be torn down via the API.",
      });
      continue;
    }
    const r = await teardownProject(ctx, p.id, {
      // The operator confirmed a decommission by name; a queued deploy must not
      // veto it (it would just fail against a server that's going away).
      force: true,
      // The whole point of the default: drop the rows, leave the workload, its data
      // and its manifest so the box can be re-imported.
      recordOnly: !destroyOnSource,
      wipeVolumes: destroyOnSource,
      // NOT forceOrphan: an orphan recorded here can never be reclaimed once the
      // server row goes, so a stubborn resource must surface as a retryable failure
      // rather than a silent leak.
    }).catch((err: unknown) => { observeCaughtError(err, "platform/engine/modules/system/server.operations"); return ({
      ok: false,
      rowDeleted: false,
      unrecoverable: [
        { step: "teardown", status: "failed" as const, error: safeErrorMessage(err) },
      ],
      orphaned: [],
    }); });

    results.push({
      id: p.id,
      name: p.name,
      // `rowDeleted`, not `ok`: the question this gates is "did the workload leave
      // the control plane", which is what makes deleting the server row safe.
      ok: r.rowDeleted,
      ...(r.orphaned.length > 0 ? { orphaned: r.orphaned.length } : {}),
      ...(r.rowDeleted && r.unrecoverable.length === 0
        ? {}
        : { error: r.unrecoverable[0]?.error ?? "Teardown failed" }),
    });
  }

  const failed = results.filter((r) => !r.ok);
  // An orphan means a resource we could not destroy and recorded for GC — and GC
  // needs this server row to reach it. Treat it as blocking so the operator retries
  // once the box answers, instead of inheriting an unreclaimable container.
  const stranded = results.filter((r) => r.ok && (r.orphaned ?? 0) > 0);

  if (failed.length > 0 || stranded.length > 0) {
    audit.recordAsync(operationAuditContext(ctx), {
      eventType: "server.removal.rejected",
      resourceType: "server",
      resourceId: id,
      after: {
        name: existing.name,
        destroyOnSource,
        workloadsRemoved: results.filter((r) => r.ok).length,
        workloadsFailed: failed.length,
        workloadsStranded: stranded.length,
      },
    });
    return {
      ok: false,
      code: "SERVER_WORKLOAD_TEARDOWN_FAILED",
      error:
        failed[0]?.error ??
        "Some resources could not be destroyed on the server and were recorded for cleanup — the server was kept so they can still be reclaimed.",
      // The server row survives, so the operator retries rather than inheriting a
      // fleet where some projects are gone and some point at nothing.
      serverRemoved: false,
      destroyOnSource,
      workloads: results,
    };
  }

  await repos.server.delete(id);
  await invalidateRemovedServer(ctx.organizationId,id);

  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server.removed",
    resourceType: "server",
    resourceId: id,
    after: {
      name: existing.name,
      sshHost: existing.sshHost,
      // Which of the two removals this was, and what it took with it. The old
      // `unboundProjects` counted projects left pointing at a dead id — a state
      // that no longer exists, since every workload is now resolved either way.
      destroyOnSource,
      workloadsRemoved: results.length,
      workloadIds: results.map((r) => r.id),
    },
  });

  return {
    ok: true,
    serverRemoved: true,
    destroyOnSource,
    workloads: results,
    removed: results.length,
  };
}

/**
 * POST /api/system/servers/:id/exec — run a command on this server's host.
 *
 * The sanctioned execution point for an agent, and the reason it exists: the only
 * other way to run a command was a custom command JOB, whose `job` tag is an
 * org-singleton — so that grant reaches EVERY server in the org and could not be
 * narrowed to one. Here the permission is asserted on the server itself, so a
 * `{server, <id>, [admin]}` grant confines an agent to exactly this box.
 *
 * `admin` rather than `write`: this is unrestricted shell as the server's SSH user
 * (root in Openship's model), which is strictly more than any other `server:write`
 * route can do. It is the same tier `/api/system/install` asserts, which is the
 * closest existing capability.
 */
async function execOnServer(
  ctx: ExecutionContext,
  id: string,
  body: Parameters<ServerOperations["exec"]>[1],
) {

  // The shared server operation asserts server:admin before calling this service
  // for every transport. Retain the organization-scoped lookup here as well.
  const server = await repos.server.getInOrganization(id, ctx.organizationId);
  if (!server) return failServer({ error: "Server not found" }, 404);

  const command = body.command?.trim();
  if (!command) return failServer({ error: "command required", code: "COMMAND_REQUIRED" }, 400);

  const result = await withServerExecution(ctx.organizationId, id, (executor) =>
      execOnHost(executor, {
        command,
        cwd: body.cwd,
        timeoutMs: body.timeoutMs,
        maxOutputBytes: body.maxOutputBytes,
      }),
      { mutation: true },
    )
    .catch((err: unknown) => {
      if (err instanceof AppError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return { transportError: message };
    });

  if ("transportError" in result) {
    return failServer(
      { error: `Could not reach the server: ${result.transportError}`, code: "SERVER_UNREACHABLE" },
      502,
    );
  }

  // The command IS recorded, unlike the counts-only audit used elsewhere: an exec
  // that ran is the single most important thing to be able to reconstruct later, and
  // the operator who granted the access is entitled to see what was done with it.
  // Output is NOT recorded — it is unbounded and may contain secrets the command read.
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server.exec",
    resourceType: "server",
    resourceId: id,
    after: {
      command,
      cwd: body.cwd ?? null,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncated: result.truncated,
      durationMs: result.durationMs,
      outputBytes: result.output.length,
    },
  });

  return result;
}

function failServer(details: Record<string, unknown>, status: number): never {
  throw new OperationError(
    String(details.error ?? "Server operation failed"),
    status,
    typeof details.code === "string" ? details.code : "SERVER_OPERATION_FAILED",
    details,
  );
}

export const serverDependencies: ServerDependencies = {
  networks: networkSetupStreams,
  collection: {
    list: listServers,
    buildServers,

    async destinations(ctx) {
      const servers = await listServers(ctx, false);
      return { servers };
    },
    create: createServer,
    ...managedServerCollection,
    testConnection,
    ...serverContainerCollection,
    ...serverClusterCollection,
    ...networkCollection,
    ...computeClusterCollection,
    ...clusterRuntimeCollection,
    ...clusterStorageCollection,
    ...managedNetworkCollection,
    ...networkPreparationCollection,
    ...networkSetupMemberCollection,
  },
  resources: {
    ...serverSecurityResources,
    ...serverLifecycleResources,
    ...serverNetworkSettings,
    ...serverFirewall,
    ...serverManagedControls,
    ...infrastructureResources,
    ...serverSwarmResources,
    get: getServer,
    buildServerStatus,
    designateBuildServer,
    reachability: probeReachability,
    update: updateServer,
    deletionPreview: serverDeletionPreview,
    remove: deleteServer,
    exec: execOnServer,
    ...serverMaintenanceResources,
    ...serverCheckResources,
    ...serverContainerResources,
    ...serverTunnelResources,
    ...serverClusterResources,
    ...serverGitHubResources,
  },
  async securityRunEvents(ctx, id, runId, signal) {
    return (await import("../updates/host-security")).hostPatchRunEvents(ctx, id, runId, signal);
  },
  installations: serverInstallationDependencies,
  containers: serverContainerStreams,
};
