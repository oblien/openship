/**
 * Move a project (its app row and every environment) to another workspace on
 * the same instance.
 *
 * This is an ownership change, not a migration: containers, volumes and
 * databases stay where they run. The app keeps the same ids, and every row that
 * carries the owning workspace is re-stamped in one transaction. Servers are
 * workspace-owned, so each server the app runs on must already be registered in
 * the destination workspace for the SAME host; the move then points the app at
 * that row. Anything that cannot follow the app safely (managed Cloud servers,
 * clusters, provider release credentials, cross-app links, backup policies
 * writing into workspace-owned storage, ...) is reported as a blocker instead of
 * being silently dropped.
 */
import { AppError, ForbiddenError, NotFoundError } from "@repo/core";
import {
  and,
  db,
  eq,
  inArray,
  notInArray,
  isNull,
  isNotNull,
  repos,
  repositoriesForTransaction,
  or,
  schema,
  sql,
  type DatabaseTransaction,
} from "@repo/db";
import type {
  ProjectWorkspaceMoveInput as WorkspaceMoveInput,
  ProjectWorkspaceMovePlan as WorkspaceMovePlan,
  ProjectWorkspaceMoveResult as WorkspaceMoveResult,
} from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { boxOwningOrgId } from "../../lib/box-org";
import { resolvesToLocalHost } from "../../lib/self-host";
import { env } from "../../config/index";
import { isControlPlaneProject } from "../../lib/resource-access";
import { readActiveProjectWork } from "./project-active-work";
import { assertProjectQuota } from "./project-crud.service";

type Reader = typeof db | DatabaseTransaction;

type WorkspaceMoveBlocker = WorkspaceMovePlan["blockers"][number];
type WorkspaceMoveServer = WorkspaceMovePlan["servers"][number];

export class WorkspaceMoveBlockedError extends AppError {
  constructor(public readonly blockers: WorkspaceMoveBlocker[]) {
    super(blockers[0]?.message ?? "This project cannot move to that workspace.", 409, "WORKSPACE_MOVE_BLOCKED");
    this.name = "WorkspaceMoveBlockedError";
  }
}

const ADMIN_ROLES = new Set(["owner", "admin"]);

function normalizeHost(host: string | null | undefined): string {
  return String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

type ServerRow = typeof schema.servers.$inferSelect;

function sameHost(source: ServerRow, target: ServerRow): boolean {
  const host = normalizeHost(source.sshHost);
  return !!host &&
    host === normalizeHost(target.sshHost) &&
    source.sshHostKey === target.sshHostKey &&
    (source.sshUser ?? "root") === (target.sshUser ?? "root") &&
    source.sshArgs === target.sshArgs &&
    (source.sshPort ?? 22) === (target.sshPort ?? 22) &&
    normalizeHost(source.sshJumpHost) === normalizeHost(target.sshJumpHost) &&
    (source.sshTransport ?? "direct") === (target.sshTransport ?? "direct");
}

/**
 * Same rule as isLocalHostRow, with the host-owning workspace resolved up front:
 * the move re-plans inside a transaction and must not open a second connection.
 */
function isLocalHost(server: ServerRow, boxOrg: string | null): boolean {
  if (server.workspaceId || server.purpose === "migration_source") return false;
  if (server.isLocal) return true;
  return resolvesToLocalHost(server) && !!boxOrg && server.organizationId === boxOrg;
}

function serverLabel(server: ServerRow): string {
  return server.name || server.sshHost || server.id;
}

/**
 * Authorization that the route permission cannot express: the destination is
 * not the request's workspace, so membership there is checked explicitly. A
 * credential bound to one workspace never acts in another.
 */
async function assertMoveAuthority(ctx: ExecutionContext, targetOrganizationId: string, reader: Reader) {
  if (!ADMIN_ROLES.has(ctx.role))
    throw new ForbiddenError("Only workspace owners and admins can move projects to another workspace.");
  if (ctx.credential?.readOnly)
    throw new ForbiddenError("A read-only credential cannot move projects.");
  if (ctx.credential?.organizationId && ctx.credential.organizationId !== targetOrganizationId)
    throw new ForbiddenError("This credential is limited to one workspace and cannot move projects out of it.");
  // Re-read both memberships and hold them through the ownership change.
  const query = reader
    .select({ role: schema.member.role, organizationId: schema.member.organizationId })
    .from(schema.member)
    .where(and(inArray(schema.member.organizationId, [ctx.organizationId, targetOrganizationId]), eq(schema.member.userId, ctx.userId)));
  const memberships = reader === db ? await query : await query.for("share");
  if (!memberships.some(row => row.organizationId === ctx.organizationId && ADMIN_ROLES.has(row.role)))
    throw new ForbiddenError("Only workspace owners and admins can move projects to another workspace.");
  const target = memberships.find(row => row.organizationId === targetOrganizationId);
  if (!target) throw new NotFoundError("Workspace");
  if (!ADMIN_ROLES.has(target.role))
    throw new ForbiddenError("You must be an owner or admin of the destination workspace.");
}

async function loadApp(projectId: string, organizationId: string, reader: Reader, lock: boolean) {
  const [env] = await reader
    .select({ groupId: schema.project.groupId })
    .from(schema.project)
    .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, organizationId), isNull(schema.project.deletedAt)))
    .limit(1);
  if (!env) throw new NotFoundError("Project", projectId);
  const appQuery = reader
    .select()
    .from(schema.projectGroup)
    .where(and(eq(schema.projectGroup.id, env.groupId), eq(schema.projectGroup.organizationId, organizationId), isNull(schema.projectGroup.deletedAt)))
    .limit(1);
  const [app] = lock ? await appQuery.for("update") : await appQuery;
  if (!app) throw new NotFoundError("Project", projectId);
  // Soft-deleted environments move too: their ids still own history rows.
  const rows = reader
    .select()
    .from(schema.project)
    .where(eq(schema.project.groupId, app.id))
    .orderBy(schema.project.id);
  const environments = lock ? await rows.for("update") : await rows;
  if (!environments.some(row => row.id === projectId && !row.deletedAt) ||
      environments.some(row => row.organizationId !== organizationId))
    throw new NotFoundError("Project", projectId);
  return { app, environments };
}

async function planWithReader(
  ctx: ExecutionContext,
  projectId: string,
  input: WorkspaceMoveInput,
  boxOrg: string | null,
  tx?: DatabaseTransaction,
): Promise<WorkspaceMovePlan & { serverMap: Map<string, string>; projectIds: string[] }> {
  const reader = tx ?? db;
  const sourceOrganizationId = ctx.organizationId;
  const targetOrganizationId = input.targetOrganizationId;
  if (targetOrganizationId === sourceOrganizationId)
    throw new AppError("The project is already in this workspace.", 409, "WORKSPACE_MOVE_SAME_WORKSPACE");
  await assertMoveAuthority(ctx, targetOrganizationId, reader);

  const { app, environments } = await loadApp(projectId, sourceOrganizationId, reader, !!tx);
  const projectIds = environments.map((row) => row.id);
  const live = environments.filter((row) => !row.deletedAt);
  const blockers: WorkspaceMoveBlocker[] = [];
  const warnings: string[] = [];
  const block = (code: string, message: string) => {
    if (!blockers.some((row) => row.code === code && row.message === message)) blockers.push({ code, message });
  };

  // ── Environment targets that are owned by the source workspace ────────────
  // Archived environments keep their history and can still own credentials.
  for (const row of environments) {
    const label = `${row.name} (${row.environmentName})`;
    if (isControlPlaneProject(row))
      block("CONTROL_PLANE", "The Openship control plane cannot move to another workspace.");
    if (row.workspaceId)
      block("MANAGED_SERVER", `${label} runs on a managed Cloud server. Migrate it to a connected server before moving it.`);
    if (row.clusterId)
      block("CLUSTER", `${label} deploys to a cluster owned by this workspace. Move it off the cluster before moving it.`);
    if (row.cloudPromotion || row.cloneTokenEncrypted || row.providerImport || row.objectStorage || row.staticPublisherKey)
      block("WORKSPACE_BINDING", "Resolve Cloud promotions and remove workspace-bound clone credentials, imports, storage or static publishing before moving this project.");
    if (row.cloudflareRelease || row.awsRelease)
      block("RELEASE_CREDENTIAL", `${label} publishes with a provider credential owned by this workspace. Remove the release destination before moving it.`);
  }

  // ── Servers: re-point each one at the destination's row for the same host ──
  const sourceServerIds = [...new Set(environments.map((row) => row.serverId).filter((id): id is string => !!id))];
  const sourceQuery = reader.select().from(schema.servers).where(and(
    inArray(schema.servers.id, sourceServerIds),
    eq(schema.servers.organizationId, sourceOrganizationId),
    eq(schema.servers.purpose, "deployment"),
    isNull(schema.servers.workspaceId),
  ));
  const sourceServers = tx ? await sourceQuery.for("share") : await sourceQuery;
  if (sourceServers.length !== sourceServerIds.length)
    block("SERVER_UNAVAILABLE", "Every environment must use a deployment server owned by this workspace.");
  const targetQuery = reader
    .select()
    .from(schema.servers)
    .where(and(
      eq(schema.servers.organizationId, targetOrganizationId),
      eq(schema.servers.purpose, "deployment"),
      isNull(schema.servers.workspaceId),
      isNull(schema.servers.oblienCredentialId),
      isNull(schema.servers.sourceMachine),
    ));
  const targetServers = tx ? await targetQuery.for("share") : await targetQuery;
  const desktop = env.DEPLOY_MODE === "desktop";
  const serverMap = new Map<string, string>();
  const servers: WorkspaceMoveServer[] = [];
  for (const source of sourceServers) {
    if (source.oblienCredentialId || source.sourceMachine) {
      block("PROVIDER_SERVER", "Migrate projects on provider-managed machines to a connected server before moving.");
      continue;
    }
    const sourceIsLocal = isLocalHost(source, boxOrg);
    const candidates: ServerRow[] = [];
    for (const target of targetServers) {
      // This host may only be driven as "local" by the workspace that owns it.
      if (sourceIsLocal) {
        if (isLocalHost(target, boxOrg)) candidates.push(target);
      } else if (!isLocalHost(target, boxOrg) && sameHost(source, target)) candidates.push(target);
    }
    const mapped = input.serverMappings?.[source.id];
    const chosen = mapped
      ? candidates.find((row) => row.id === mapped)
      : candidates.length === 1 ? candidates[0] : undefined;
    servers.push({
      sourceId: source.id,
      name: serverLabel(source),
      host: source.sshHost ?? null,
      targetId: chosen?.id ?? null,
      candidates: candidates.map((row) => ({ id: row.id, name: serverLabel(row), host: row.sshHost ?? null })),
    });
    if (chosen) {
      serverMap.set(source.id, chosen.id);
      continue;
    }
    if (mapped)
      block("SERVER_MAPPING_INVALID", `The chosen destination server for ${serverLabel(source)} does not point at the same host.`);
    else if (candidates.length > 1)
      block("SERVER_MAPPING_REQUIRED", `Choose which destination server to use for ${serverLabel(source)}.`);
    else if (sourceIsLocal)
      block("LOCAL_HOST", `Server ${serverLabel(source)} is this Openship host, which only the workspace that owns the host can deploy to.`);
    else
      block("SERVER_MISSING", `Add server ${serverLabel(source)} (${source.sshHost ?? "same host"}) to the destination workspace before moving.`);
  }
  // Environments without a server use the local target, which is limited to the host-owning workspace.
  if (!desktop && targetOrganizationId !== boxOrg && live.some((row) => !row.serverId && !row.workspaceId && !row.cloudflareRelease && !row.awsRelease && !row.clusterId)) {
    if (live.some((row) => !row.serverId && row.activeDeploymentId))
      block("LOCAL_HOST", "This project runs on this Openship host, which only the workspace that owns the host can deploy to. Migrate it to a connected server first.");
    else
      warnings.push("Environments without a server will need one selected in the destination workspace before deploying.");
  }

  if (projectIds.length) {
    // ── Records that would point back into the source workspace ─────────────
    const [secret, pins, previews, historicalTarget, hostedDns, actionLinks, actionDeploys, clusterDbs, webmail, backupPolicies, links] = await Promise.all([
      reader.select({ id: schema.envVar.id }).from(schema.envVar)
        .where(and(inArray(schema.envVar.projectId, projectIds), isNotNull(schema.envVar.externalSecret))).limit(1),
      reader.select({ id: schema.deployment.id }).from(schema.deployment)
        .where(and(inArray(schema.deployment.projectId, projectIds),
          sql`${schema.deployment.externalSecretPins} <> '[]'::jsonb`)).limit(1),
      reader.select({ source: schema.pullRequestPreview.sourceProjectId, preview: schema.pullRequestPreview.projectId })
        .from(schema.pullRequestPreview)
        .where(or(inArray(schema.pullRequestPreview.sourceProjectId, projectIds), inArray(schema.pullRequestPreview.projectId, projectIds))),
      reader.select({ id: schema.deployment.id }).from(schema.deployment)
        .where(and(inArray(schema.deployment.projectId, projectIds),
          sql`${schema.deployment.meta}->>'serverId' IS NOT NULL`,
          notInArray(sql`${schema.deployment.meta}->>'serverId'`, sourceServerIds),
        )).limit(1),
      reader.select({ id: schema.hostedDnsRecord.projectId }).from(schema.hostedDnsRecord).where(inArray(schema.hostedDnsRecord.projectId, projectIds)).limit(1),
      reader.select({ id: schema.actionProject.projectId }).from(schema.actionProject).where(inArray(schema.actionProject.projectId, projectIds)).limit(1),
      reader.select({ id: schema.actionDeployment.projectId }).from(schema.actionDeployment).where(inArray(schema.actionDeployment.projectId, projectIds)).limit(1),
      reader.select({ id: schema.clusterDatabase.id }).from(schema.clusterDatabase).where(inArray(schema.clusterDatabase.projectId, projectIds)).limit(1),
      reader.select({ id: schema.mailServers.serverId }).from(schema.mailServers).where(inArray(schema.mailServers.webmailProjectId, projectIds)).limit(1),
      reader.select({ id: schema.backupPolicy.id }).from(schema.backupPolicy).where(inArray(schema.backupPolicy.projectId, projectIds)).limit(1),
      reader
        .select({ source: schema.projectConnection.sourceProjectId, target: schema.projectConnection.targetProjectId })
        .from(schema.projectConnection)
        .where(or(inArray(schema.projectConnection.sourceProjectId, projectIds), inArray(schema.projectConnection.targetProjectId, projectIds))),
    ]);
    if (hostedDns.length)
      block("HOSTED_DNS", "This project has DNS records managed with this workspace's DNS credentials. Remove them before moving.");
    if (actionLinks.length || actionDeploys.length)
      block("ACTIONS", "This project is linked to Actions workflows in this workspace. Unlink them before moving.");
    if (clusterDbs.length)
      block("CLUSTER_DATABASE", "This project has cluster databases owned by this workspace. Remove them before moving.");
    if (webmail.length)
      block("WEBMAIL", "This project serves webmail for a mail server in this workspace and cannot move.");
    if (backupPolicies.length)
      block("BACKUP_POLICY", "This project has backup policies that write to this workspace's backup destinations. Remove them, move the project, then set up backups in the destination workspace.");
    const owned = new Set(projectIds);
    if (historicalTarget.length)
      block("DEPLOYMENT_TARGET", "An older deployment points to a server outside the current project. Review its rollback targets before moving.");
    if (secret.length || pins.length)
      block("EXTERNAL_SECRET", "This project or its deployment history references secrets owned by this workspace.");
    if (previews.some(row => !owned.has(row.source) || (row.preview && !owned.has(row.preview))))
      block("LINKED_PREVIEW", "This project and its pull request previews must stay in the same workspace.");
    if (links.some((link) => !owned.has(link.source) || !owned.has(link.target)))
      block("PROJECT_CONNECTION", "This project is connected to other projects in this workspace. Remove those connections before moving.");

    // Ownership of these records also depends on credentials, actors, or
    // hosts in the source organization. Rewriting the organization alone
    // would break restores or grant access to the previous workspace.
    const [backup, restore, migrationHistory, automation, webhook] = await Promise.all([
      reader.select({ id: schema.backupRun.id }).from(schema.backupRun)
        .where(inArray(schema.backupRun.projectId, projectIds)).limit(1),
      reader.select({ id: schema.backupRestore.id }).from(schema.backupRestore)
        .where(inArray(schema.backupRestore.projectId, projectIds)).limit(1),
      reader.select({ id: schema.dockerMigrationRun.id }).from(schema.dockerMigrationRun)
        .where(inArray(schema.dockerMigrationRun.projectId, projectIds)).limit(1),
      reader.select({ id: schema.assistantAutomation.id }).from(schema.assistantAutomation)
        .where(inArray(schema.assistantAutomation.projectId, projectIds)).limit(1),
      reader.select({ id: schema.incomingWebhook.id }).from(schema.incomingWebhook)
        .where(inArray(schema.incomingWebhook.projectId, projectIds)).limit(1),
    ]);
    if (backup.length || restore.length)
      block("BACKUP_HISTORY", "Backup and restore history is tied to the original workspace and cannot be moved.");
    if (migrationHistory.length)
      block("MIGRATION_HISTORY", "Migration recovery records are tied to servers in the original workspace and cannot be moved.");
    if (automation.length)
      block("ASSISTANT_AUTOMATION", "Remove project assistant automations before moving to another workspace.");
    if (webhook.length)
      block("INCOMING_WEBHOOK", "Remove incoming webhooks before moving and recreate them in the destination workspace.");

    // ── Running work would finish against the old owner ──────────────────────
    const workRepos = tx ? repositoriesForTransaction(tx) : repos;
    for (const id of projectIds) {
      const work = await readActiveProjectWork(id, workRepos);
      if (work.activeDeployments.length || work.runs.length || work.restores.length || work.migration) {
        block("ACTIVE_WORK", "A deployment, backup, restore or migration is running for this project. Wait for it to finish.");
        break;
      }
    }
  }

  // ── Destination naming ─────────────────────────────────────────────────────
  const [slugTaken] = await reader
    .select({ id: schema.projectGroup.id })
    .from(schema.projectGroup)
    .where(and(
      eq(schema.projectGroup.organizationId, targetOrganizationId),
      eq(schema.projectGroup.slug, app.slug),
      isNull(schema.projectGroup.deletedAt),
    ))
    .limit(1);
  if (slugTaken)
    block("SLUG_CONFLICT", `The destination workspace already has a project named ${app.slug}. Rename one of them first.`);

  // ── Things that keep working but need attention afterwards ─────────────────
  const installationIds = [...new Set(
    [app.installationId, ...environments.map((row) => row.installationId)].filter((id): id is number => typeof id === "number"),
  )];
  if (installationIds.length) {
    const reachable = await reader
      .select({ installationId: schema.gitInstallation.installationId })
      .from(schema.gitInstallation)
      .where(and(
        eq(schema.gitInstallation.organizationId, targetOrganizationId),
        inArray(schema.gitInstallation.installationId, installationIds),
      ));
    if (new Set(reachable.map(row => row.installationId)).size !== installationIds.length)
      block("GIT_INSTALLATION", "Connect the project's Git account in the destination workspace before moving.");
  }
  warnings.push("Access granted to individual members of this workspace is removed. Grant access again in the destination workspace if needed.");

  return {
    ok: blockers.length === 0,
    groupId: app.id,
    name: app.name,
    sourceOrganizationId,
    targetOrganizationId,
    environments: live.map((row) => ({ id: row.id, name: row.name, environmentName: row.environmentName })),
    servers,
    blockers,
    warnings,
    serverMap,
    projectIds,
  };
}

function publicPlan(plan: Awaited<ReturnType<typeof planWithReader>>): WorkspaceMovePlan {
  const { serverMap: _serverMap, projectIds: _projectIds, ...rest } = plan;
  return rest;
}

/** Dry run: what would move, what must be fixed first, and how servers map. */
export async function planProjectWorkspaceMove(
  ctx: ExecutionContext,
  projectId: string,
  input: WorkspaceMoveInput,
): Promise<WorkspaceMovePlan> {
  return publicPlan(await planWithReader(ctx, projectId, input, await boxOwningOrgId()));
}

/** Move the app and all of its environments. Re-plans under a row lock, so a stale preview cannot slip through. */
export async function moveProjectToWorkspace(
  ctx: ExecutionContext,
  projectId: string,
  input: WorkspaceMoveInput,
): Promise<WorkspaceMoveResult> {
  const target = input.targetOrganizationId;
  const boxOrg = await boxOwningOrgId();
  // The checked plan also verifies membership, so the quota below never answers for a stranger's workspace.
  const checked = await planWithReader(ctx, projectId, input, boxOrg);
  if (!checked.ok) throw new WorkspaceMoveBlockedError(checked.blockers);
  // Counts the destination's projects like a new one, so a move is not a way around the cap.
  await assertProjectQuota(target);
  return db.transaction(async (tx) => {
    // Re-plan under the app row lock so a concurrent edit cannot slip between check and write.
    const plan = await planWithReader(ctx, projectId, input, boxOrg, tx);
    if (!plan.ok) throw new WorkspaceMoveBlockedError(plan.blockers);
    const ids = plan.projectIds;
    const moved: Record<string, number> = {};
    const count = (name: string, rows: unknown[]) => {
      if (rows.length) moved[name] = rows.length;
    };

    // Reminder throttles are local to the source workspace. Their composite
    // owner FK must be released before the project changes organization.
    count("application_failure_reminder_removed", await tx.delete(schema.applicationFailureReminder)
      .where(and(eq(schema.applicationFailureReminder.organizationId, ctx.organizationId),
        inArray(schema.applicationFailureReminder.projectId, ids)))
      .returning({ projectId: schema.applicationFailureReminder.projectId }));

    count("project_app", await tx.update(schema.projectGroup)
      .set({ organizationId: target, updatedAt: new Date() })
      .where(eq(schema.projectGroup.id, plan.groupId))
      .returning());
    for (const env of ids) {
      const [row] = await tx.select({ serverId: schema.project.serverId }).from(schema.project).where(eq(schema.project.id, env));
      const serverId = row?.serverId ? plan.serverMap.get(row.serverId) : null;
      if (!row || serverId === undefined) throw new NotFoundError("Project", env);
      await tx.update(schema.project)
        .set({ organizationId: target, serverId, updatedAt: new Date() })
        .where(eq(schema.project.id, env));
    }
    moved.project = ids.length;

    // Deployment snapshots name the server the next restore or rollback targets.
    for (const [from, to] of plan.serverMap) {
      await tx.update(schema.deployment)
        .set({ meta: sql`jsonb_set(${schema.deployment.meta}, '{serverId}', to_jsonb(${to}::text))` })
        .where(and(inArray(schema.deployment.projectId, ids), sql`${schema.deployment.meta}->>'serverId' = ${from}`));
      await tx.update(schema.serviceIncident)
        .set({ serverId: to })
        .where(and(inArray(schema.serviceIncident.projectId, ids), eq(schema.serviceIncident.serverId, from)));
      await tx.update(schema.orphanedResource)
        .set({ serverId: to })
        .where(and(inArray(schema.orphanedResource.projectId, ids), eq(schema.orphanedResource.serverId, from)));
    }

    const restamp = async (name: string, run: () => Promise<unknown[]>) => count(name, await run());
    await restamp("deployment", () => tx.update(schema.deployment).set({ organizationId: target }).where(inArray(schema.deployment.projectId, ids)).returning());
    await restamp("orphaned_resource", () => tx.update(schema.orphanedResource).set({ organizationId: target }).where(inArray(schema.orphanedResource.projectId, ids)).returning());
    await restamp("project_connection", () => tx.update(schema.projectConnection).set({ organizationId: target }).where(inArray(schema.projectConnection.targetProjectId, ids)).returning());
    await restamp("pull_request_preview", () => tx.update(schema.pullRequestPreview).set({ organizationId: target }).where(or(inArray(schema.pullRequestPreview.sourceProjectId, ids), inArray(schema.pullRequestPreview.projectId, ids))).returning());
    await restamp("route_rule", () => tx.update(schema.routeRule).set({ organizationId: target }).where(inArray(schema.routeRule.projectId, ids)).returning());
    await restamp("project_security", () => tx.update(schema.projectSecurity).set({ organizationId: target }).where(inArray(schema.projectSecurity.projectId, ids)).returning());
    await restamp("service_incident", () => tx.update(schema.serviceIncident).set({ organizationId: target }).where(inArray(schema.serviceIncident.projectId, ids)).returning());
    await restamp("update_status", () => tx.update(schema.updateStatus).set({ organizationId: target }).where(inArray(schema.updateStatus.projectId, ids)).returning());
    await restamp("webhook_delivery", () => tx.update(schema.webhookDelivery).set({ organizationId: target }).where(inArray(schema.webhookDelivery.projectId, ids)).returning());
    await restamp("cloud_build_activity", () => tx.update(schema.cloudBuildActivity).set({ organizationId: target }).where(inArray(schema.cloudBuildActivity.projectId, ids)).returning());

    // Grants name members of the source workspace; they must not follow the app.
    const services = await tx.select({ id: schema.service.id }).from(schema.service).where(inArray(schema.service.projectId, ids));
    const resourceIds = [plan.groupId, ...ids, ...services.map((row) => row.id)];
    const revoked = await tx.delete(schema.resourceGrant)
      .where(and(eq(schema.resourceGrant.organizationId, ctx.organizationId), eq(schema.resourceGrant.resourceType, "project"), inArray(schema.resourceGrant.resourceId, resourceIds)))
      .returning();
    count("resource_grant_removed", revoked);

    return { ok: true as const, groupId: plan.groupId, organizationId: target, projectIds: ids, moved, warnings: plan.warnings };
  });
}
