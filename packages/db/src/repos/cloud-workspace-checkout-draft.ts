import { and, eq, isNull, lt, notExists, or, sql } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "../client";
import { cloudDockerWorkspace, cloudWorkspace, dockerMigrationRun, project, servers } from "../schema";
import { activeMigration } from "./docker-migration.repo";

export function checkoutDraftFilter(db: Database | DatabaseTransaction, before: Date) {
  return and(
    // A purchase intent gets a deterministic ID. The default project space
    // and explicitly linked installations have a different lifecycle.
    sql`${cloudWorkspace.id} ~ '^cws_[0-9a-f]{64}$'`,
    lt(cloudWorkspace.updatedAt, before),
    eq(cloudWorkspace.planTierId, "free"),
    isNull(cloudWorkspace.currentPeriodStart),
    isNull(cloudWorkspace.currentPeriodEnd),
    isNull(cloudWorkspace.deletionInProgress),
    isNull(cloudWorkspace.remote),
    isNull(cloudWorkspace.operation),
    isNull(cloudWorkspace.activity),
    isNull(cloudWorkspace.subscriptionChange),
    sql`${cloudWorkspace.linkedProjects} = '[]'::jsonb`,
    notExists(db.select({ id: project.id }).from(project)
      .where(eq(project.workspaceId, cloudWorkspace.id))),
    notExists(db.select({ id: cloudDockerWorkspace.id }).from(cloudDockerWorkspace)
      .where(eq(cloudDockerWorkspace.ownerWorkspaceId, cloudWorkspace.id))),
    notExists(db.select({ id: dockerMigrationRun.id }).from(dockerMigrationRun)
      .innerJoin(servers, or(eq(servers.id, dockerMigrationRun.sourceServerId), eq(servers.id, dockerMigrationRun.targetServerId)))
      .where(and(eq(servers.workspaceId, cloudWorkspace.id), activeMigration))),
  );
}
