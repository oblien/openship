import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
  ACTIONS_MAX_JOBS,
  ACTIONS_MAX_LOG_BYTES,
  AppError,
  actionFinished,
  actionRunnerMismatch,
  generateId,
  type GitRepositoryRef,
  type ActionJobSpec,
  type ActionWorkerEvent,
  type ActionRunAdmission,
} from "@repo/core";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "../client";
import {
  actionDelivery,
  actionEvent,
  actionJob,
  actionRun,
  actionRunner,
  actionWorkflow,
  actionProject,
  actionRunnerSession,
} from "../schema/actions";
import { backupDestination } from "../schema/backup";
import { organization } from "../schema/organization";
import { createActionProjectRepo } from "./action-project.repo";
import { withProjectWorkAdmission } from "./project-work-admission";
import { createActionGitHubRepo } from "./action-github.repo";
import { actionRunnerAllocationCount } from "./action-runner-allocation";
import { actionRunAdmitted, actionRunnerAdmitted } from "./action-run-admission";

export type ActionRunner = typeof actionRunner.$inferSelect;
export type ActionWorkflow = typeof actionWorkflow.$inferSelect;
export type ActionRun = typeof actionRun.$inferSelect;
export type ActionJob = typeof actionJob.$inferSelect;
export type ActionDelivery = typeof actionDelivery.$inferSelect;
type NewRun = typeof actionRun.$inferInsert;
type NewWorkflow = typeof actionWorkflow.$inferInsert;
type NewRunner = typeof actionRunner.$inferInsert;
type WorkflowWrite = {
  value: NewWorkflow;
  projectIds?: string[];
  expectedProjectIds?: string[];
  /** Repository imports attach existing records without replacing their settings. */
  createOnly?: boolean;
};

/** All public lookups include organizationId. Only the dispatcher scans across owners. */
export function createActionsRepo(db: Database) {
  const runWhere = (org: string, id: string) =>
    and(eq(actionRun.organizationId, org), eq(actionRun.id, id));
  const jobWhere = (org: string, id: string) =>
    and(eq(actionJob.organizationId, org), eq(actionJob.id, id));
  const runnerWhere = (org: string, id: string) =>
    and(eq(actionRunner.organizationId, org), eq(actionRunner.id, id));
  const workflowWhere = (org: string, id: string) =>
    and(eq(actionWorkflow.organizationId, org), eq(actionWorkflow.id, id));
  const deliveryWhere = (org: string, id: string) =>
    and(eq(actionDelivery.organizationId, org), eq(actionDelivery.id, id));
  const writeWorkflow = async (
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    { value, projectIds, expectedProjectIds, createOnly }: WorkflowWrite,
  ) => {
    const { id, organizationId, createdAt, nextNumber, ...changes } = value;
    if (createOnly) {
      const [inserted] = await tx
        .insert(actionWorkflow)
        .values(value)
        .onConflictDoNothing({ target: actionWorkflow.id })
        .returning();
      const workflow =
        inserted ??
        (
          await tx
            .select()
            .from(actionWorkflow)
            .where(workflowWhere(organizationId, id))
            .for("update")
        )[0];
      if (!workflow) throw new AppError("Workflow not found", 404, "ACTIONS_WORKFLOW_NOT_FOUND");
      // A concurrent import or edit may have changed the destinations after the
      // caller authorized this file. Never attach a project to unchecked access.
      if (
        !inserted &&
        (workflow.controller !== (value.controller ?? "openship") ||
          workflow.owner !== (value.owner ?? null) ||
          workflow.repo !== (value.repo ?? null) ||
          workflow.ref !== (value.ref ?? "main") ||
          workflow.path !== value.path ||
          !isDeepStrictEqual(workflow.runnerIds, value.runnerIds ?? []))
      )
        throw new AppError(
          "Workflow access changed during import. Reload the workflows before trying again.",
          409,
          "ACTIONS_WORKFLOW_CHANGED",
        );
      if (projectIds?.length)
        await tx
          .insert(actionProject)
          .values(
            projectIds.map((projectId) => ({
              organizationId,
              workflowId: id,
              projectId,
              required: false,
            })),
          )
          .onConflictDoNothing();
      return workflow;
    }
    const [previous] = await tx
      .select()
      .from(actionWorkflow)
      .where(workflowWhere(organizationId, id))
      .for("update");
    if (
      previous &&
      (previous.controller !== (value.controller ?? previous.controller) ||
        previous.owner !== value.owner ||
        previous.repo !== value.repo ||
        previous.path !== value.path ||
        !isDeepStrictEqual(previous.runnerIds, value.runnerIds))
    ) {
      const [run] = await tx
        .select({ id: actionRun.id })
        .from(actionRun)
        .where(
          and(
            eq(actionRun.workflowId, id),
            eq(actionRun.organizationId, organizationId),
            isNull(actionRun.settledAt),
          ),
        )
        .limit(1);
      const [session] = await tx
        .select({ id: actionRunnerSession.id })
        .from(actionRunnerSession)
        .where(
          and(
            eq(actionRunnerSession.workflowId, id),
            eq(actionRunnerSession.organizationId, organizationId),
            isNull(actionRunnerSession.cleanedAt),
          ),
        )
        .limit(1);
      if (run || session)
        throw new AppError(
          "Finish this workflow's runs before changing its controller, repository or runners",
          409,
          "ACTIONS_WORKFLOW_BUSY",
        );
    }
    const currentLinks = await tx
      .select()
      .from(actionProject)
      .where(
        and(eq(actionProject.organizationId, organizationId), eq(actionProject.workflowId, id)),
      );
    if (
      projectIds &&
      expectedProjectIds &&
      (currentLinks.length !== expectedProjectIds.length ||
        currentLinks.some((link) => !expectedProjectIds.includes(link.projectId)))
    )
      throw new AppError(
        "Linked projects changed. Reload the workflow before saving.",
        409,
        "ACTIONS_PROJECT_LINKS_CHANGED",
      );
    if (
      projectIds &&
      currentLinks.some((link) => link.required && !projectIds.includes(link.projectId))
    )
      throw new AppError(
        "Remove this workflow from the project's required checks before unlinking it",
        409,
        "ACTIONS_WORKFLOW_REQUIRED",
      );
    const [workflow] = await tx
      .insert(actionWorkflow)
      .values(value)
      .onConflictDoUpdate({
        target: actionWorkflow.id,
        set: { ...changes, updatedAt: new Date() },
        setWhere: eq(actionWorkflow.organizationId, organizationId),
      })
      .returning();
    if (!workflow) throw new AppError("Workflow not found", 404, "ACTIONS_WORKFLOW_NOT_FOUND");
    if (projectIds) {
      await tx
        .delete(actionProject)
        .where(
          and(eq(actionProject.organizationId, organizationId), eq(actionProject.workflowId, id)),
        );
      if (projectIds.length)
        await tx.insert(actionProject).values(
          projectIds.map((projectId) => ({
            organizationId,
            workflowId: id,
            projectId,
            required: currentLinks.some((link) => link.projectId === projectId && link.required),
          })),
        );
    }
    return workflow;
  };
  const saveWorkflows = async (entries: WorkflowWrite[]) => {
    if (!entries.length) return [];
    const org = entries[0]!.value.organizationId;
    if (entries.some((entry) => entry.value.organizationId !== org))
      throw new AppError(
        "Workflows must belong to one organization",
        400,
        "ACTIONS_ORGANIZATION_MISMATCH",
      );
    const saved = await withProjectWorkAdmission(
      db,
      entries.flatMap((entry) => [
        ...(entry.projectIds ?? []),
        ...(entry.expectedProjectIds ?? []),
      ]),
      org,
      async (tx) => {
        // The FK only checks existence. Hold the destination through commit so
        // a concurrent soft delete either sees the workflow or wins this lock.
        const locked = new Set<string>();
        const lockStorage = async (workflows: Iterable<NewWorkflow>) => {
          const ids = new Set<string>();
          for (const { storageDestinationId: id } of workflows)
            if (id != null && !locked.has(id)) ids.add(id);
          if (!ids.size) return;
          const active = await tx
            .select({ id: backupDestination.id })
            .from(backupDestination)
            .where(
              and(
                eq(backupDestination.organizationId, org),
                inArray(backupDestination.id, [...ids]),
                isNull(backupDestination.deletedAt),
              ),
            )
            .orderBy(backupDestination.id)
            .for("share");
          if (active.length !== ids.size)
            throw new AppError(
              "Actions storage destination is no longer available. Choose another destination.",
              409,
              "ACTIONS_STORAGE_UNAVAILABLE",
            );
          for (const { id } of active) locked.add(id);
        };
        await lockStorage(entries.map((entry) => entry.value));
        const rows = new Map<string, ActionWorkflow>();
        // Stable row order also serializes concurrent imports and normal edits.
        for (const entry of [...entries].sort((a, b) => a.value.id.localeCompare(b.value.id)))
          rows.set(entry.value.id, await writeWorkflow(tx, entry));
        // Partial updates and create-only imports can retain an existing binding.
        await lockStorage(rows.values());
        return entries.map((entry) => rows.get(entry.value.id)!);
      },
    );
    if (!saved) throw new AppError("A linked project is unavailable", 409, "PROJECT_UNAVAILABLE");
    return saved;
  };
  return {
    ...createActionProjectRepo(db),
    ...createActionGitHubRepo(db),
    async enqueueDelivery(
      input: Pick<
        ActionDelivery,
        "organizationId" | "workflowId" | "deliveryId" | "eventName" | "payload"
      >,
    ) {
      await db
        .insert(actionDelivery)
        .values({ ...input, id: generateId("adel") })
        .onConflictDoNothing();
    },
    async pendingDeliveries(now = new Date(), limit = 20) {
      return db
        .select()
        .from(actionDelivery)
        .where(
          and(
            isNull(actionDelivery.finishedAt),
            lt(actionDelivery.retryAt, now),
            or(isNull(actionDelivery.leaseUntil), lt(actionDelivery.leaseUntil, now)),
          ),
        )
        .orderBy(asc(actionDelivery.retryAt))
        .limit(limit);
    },
    async claimDelivery(org: string, id: string, owner: string, now = new Date()) {
      return (
        await db
          .update(actionDelivery)
          .set({
            leaseOwner: owner,
            leaseUntil: new Date(now.getTime() + 90_000),
            attempts: sql`${actionDelivery.attempts} + 1`,
          })
          .where(
            and(
              deliveryWhere(org, id),
              isNull(actionDelivery.finishedAt),
              lt(actionDelivery.retryAt, now),
              or(isNull(actionDelivery.leaseUntil), lt(actionDelivery.leaseUntil, now)),
            ),
          )
          .returning()
      )[0];
    },
    async renewDelivery(org: string, id: string, owner: string) {
      return (
        await db
          .update(actionDelivery)
          .set({ leaseUntil: new Date(Date.now() + 90_000) })
          .where(
            and(
              deliveryWhere(org, id),
              eq(actionDelivery.leaseOwner, owner),
              gt(actionDelivery.leaseUntil, new Date()),
              isNull(actionDelivery.finishedAt),
            ),
          )
          .returning()
      )[0];
    },
    async finishDelivery(
      org: string,
      id: string,
      owner: string,
      error: string | null,
      retryAt?: Date,
    ) {
      await db
        .update(actionDelivery)
        .set({
          error,
          retryAt,
          leaseOwner: null,
          leaseUntil: null,
          ...(!retryAt && { finishedAt: new Date(), payload: {} }),
        })
        .where(
          and(
            deliveryWhere(org, id),
            eq(actionDelivery.leaseOwner, owner),
            gt(actionDelivery.leaseUntil, new Date()),
          ),
        );
    },
    async pruneDeliveries(cutoff: Date) {
      await db.delete(actionDelivery).where(lt(actionDelivery.finishedAt, cutoff));
    },
    /** Older releases queued full webhook payloads for GitHub-owned workflows.
     * Their runs are polled from GitHub every 30 seconds, so release those
     * redundant payloads in bounded batches without forcing extra API polls.
     * Keep OpenShip-owned deliveries and any delivery with a live lease intact. */
    async settleGitHubObserverDeliveries(limit = 500) {
      const now = new Date();
      return db.transaction(async (tx) => {
        const candidates = await tx
          .select({ id: actionDelivery.id })
          .from(actionDelivery)
          .innerJoin(
            actionWorkflow,
            and(
              eq(actionWorkflow.id, actionDelivery.workflowId),
              eq(actionWorkflow.organizationId, actionDelivery.organizationId),
            ),
          )
          .where(
            and(
              isNull(actionDelivery.finishedAt),
              eq(actionWorkflow.controller, "github"),
              or(isNull(actionDelivery.leaseUntil), lt(actionDelivery.leaseUntil, now)),
            ),
          )
          .orderBy(asc(actionDelivery.createdAt))
          .limit(limit);
        if (!candidates.length) return 0;
        const settled = await tx
          .update(actionDelivery)
          .set({
            finishedAt: now,
            payload: {},
            error: null,
            leaseOwner: null,
            leaseUntil: null,
          })
          .where(
            and(
              inArray(actionDelivery.id, candidates.map((row) => row.id)),
              isNull(actionDelivery.finishedAt),
              or(isNull(actionDelivery.leaseUntil), lt(actionDelivery.leaseUntil, now)),
            ),
          )
          .returning();
        return settled.length;
      });
    },
    /** Small batches; never remove active work, retained objects or a retry's parent. */
    async pruneRuns(cutoff: Date) {
      await db.execute(sql`DELETE FROM action_run WHERE id IN (
        SELECT r.id FROM action_run r WHERE r.settled_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM action_storage_object s WHERE s.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM action_run retry WHERE retry.original_run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM action_deployment d WHERE d.organization_id = r.organization_id
          AND d.revision = r.revision AND d.ref = r.ref AND d.requirements ? r.workflow_id
          AND d.status IN ('waiting', 'blocked', 'deploying'))
        ORDER BY r.settled_at LIMIT 100
      )`);
    },
    /** Operator pool reconciliation, never exposed as an unscoped public list. */
    async cloudRunners() {
      return db
        .select()
        .from(actionRunner)
        .where(sql`${actionRunner.cloudPoolId} IS NOT NULL`);
    },
    /** A controller move changes runtime URLs and signing keys. Drain first. */
    async unsettledRunCount() {
      return (
        (await db.select({ value: count() }).from(actionRun).where(isNull(actionRun.settledAt)))[0]
          ?.value ?? 0
      );
    },
    /** Job schedules use the Actions run itself as their execution history. */
    async runsForJob(org: string, key: string, limit = 50) {
      return db
        .select()
        .from(actionRun)
        .where(
          and(
            eq(actionRun.organizationId, org),
            sql`${actionRun.configuration} -> 'sourceJob' ->> 'key' = ${key}`,
          ),
        )
        .orderBy(desc(actionRun.createdAt), desc(actionRun.attempt))
        .limit(limit);
    },
    /** Internal authority check only: never expose foreign-tenant records. A
     * local ID must not be retried through a linked owner's Cloud credential. */
    async resourceExists(
      type: "actionWorkflow" | "actionRun" | "actionRunner" | "actionJob",
      id: string,
    ) {
      const table = { actionWorkflow, actionRun, actionRunner, actionJob }[type];
      return !!(await db.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1))[0];
    },
    async listRunners(org: string) {
      return db
        .select()
        .from(actionRunner)
        .where(eq(actionRunner.organizationId, org))
        .orderBy(asc(actionRunner.createdAt));
    },
    async runner(org: string, id: string) {
      return (await db.select().from(actionRunner).where(runnerWhere(org, id)).limit(1))[0];
    },
    async saveRunner(value: NewRunner) {
      const { id, organizationId, createdAt, ...changes } = value;
      return db.transaction(async (tx) => {
        // Admission takes the same organization lock. A slow capability probe
        // must not let an administrator change a runner after a job reserves it.
        await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, organizationId))
          .for("update");
        const [current] = await tx
          .select()
          .from(actionRunner)
          .where(runnerWhere(organizationId, id))
          .for("update");
        if (
          current &&
          (current.serverId !== (value.serverId ?? null) ||
            current.cloudPoolId !== (value.cloudPoolId ?? null) ||
            current.cloudProfileId !== (value.cloudProfileId ?? null) ||
            !isDeepStrictEqual(current.config, value.config))
        ) {
          if (await actionRunnerAllocationCount(tx, organizationId, { id, cloudPoolId: null }))
            throw new AppError(
              "Wait for this runner's jobs to finish before changing its configuration",
              409,
              "ACTIONS_RUNNER_BUSY",
            );
        }
        const [saved] = await tx
          .insert(actionRunner)
          .values(value)
          .onConflictDoUpdate({
            target: actionRunner.id,
            set: { ...changes, updatedAt: new Date() },
            setWhere: eq(actionRunner.organizationId, organizationId),
          })
          .returning();
        if (!saved)
          throw new AppError(
            "Actions runner belongs to another organization",
            404,
            "ACTIONS_RUNNER_NOT_FOUND",
          );
        return saved;
      });
    },
    async recordRunnerProbe(
      org: string,
      id: string,
      data: Pick<ActionRunner, "capabilities" | "error" | "checkedAt">,
    ) {
      // A probe cannot replay a stale copy of configuration over a newer edit.
      return (
        await db
          .update(actionRunner)
          .set({ ...data, updatedAt: new Date() })
          .where(runnerWhere(org, id))
          .returning()
      )[0];
    },
    async disableRunner(org: string, id: string) {
      // History retains runner identity. Disabling removes it from scheduling.
      await db
        .update(actionRunner)
        .set({ enabled: false, updatedAt: new Date() })
        .where(runnerWhere(org, id));
    },
    async listWorkflows(org: string, projectId?: string) {
      return db
        .select()
        .from(actionWorkflow)
        .where(
          and(
            eq(actionWorkflow.organizationId, org),
            projectId
              ? sql`EXISTS (SELECT 1 FROM ${actionProject} WHERE ${actionProject.workflowId} = ${actionWorkflow.id} AND ${actionProject.organizationId} = ${org} AND ${actionProject.projectId} = ${projectId})`
              : undefined,
          ),
        )
        .orderBy(desc(actionWorkflow.updatedAt));
    },
    async workflow(org: string, id: string) {
      return (await db.select().from(actionWorkflow).where(workflowWhere(org, id)).limit(1))[0];
    },
    saveWorkflows,
    async saveWorkflow(value: NewWorkflow, projectIds?: string[], expectedProjectIds?: string[]) {
      return (await saveWorkflows([{ value, projectIds, expectedProjectIds }]))[0]!;
    },
    async workflowError(org: string, id: string, error: string | null) {
      await db.update(actionWorkflow).set({ lastError: error }).where(workflowWhere(org, id));
    },
    async refreshDefinition(
      org: string,
      id: string,
      definition: ActionWorkflow["definition"],
      expectedUpdatedAt: Date,
    ) {
      // A webhook must not overwrite an administrator's concurrent edit.
      await db
        .update(actionWorkflow)
        .set({ definition, lastError: null })
        .where(and(workflowWhere(org, id), eq(actionWorkflow.updatedAt, expectedUpdatedAt)));
    },
    async disableWorkflow(org: string, id: string) {
      await db
        .update(actionWorkflow)
        .set({ enabled: false, updatedAt: new Date() })
        .where(workflowWhere(org, id));
    },
    /** Internal webhook/schedule lookup. The caller reauthorizes each saved delegation. */
    async matchingWorkflows(ref?: GitRepositoryRef, organizationIds?: readonly string[]) {
      return db
        .select()
        .from(actionWorkflow)
        .where(
          and(
            eq(actionWorkflow.enabled, true),
            organizationIds && inArray(actionWorkflow.organizationId, [...organizationIds]),
            ref ? eq(actionWorkflow.gitProvider, ref.provider) : undefined,
            ref ? eq(actionWorkflow.owner, ref.namespace.toLowerCase()) : undefined,
            ref ? eq(actionWorkflow.repo, ref.name.toLowerCase()) : undefined,
          ),
        );
    },
    async runnerBusy(org: string, id: string) {
      return (await actionRunnerAllocationCount(db, org, { id, cloudPoolId: null })) > 0;
    },
    async runs(org: string, workflowId?: string, limit = 30, projectId?: string) {
      return db
        .select()
        .from(actionRun)
        .where(
          and(
            eq(actionRun.organizationId, org),
            workflowId ? eq(actionRun.workflowId, workflowId) : undefined,
            projectId
              ? sql`EXISTS (SELECT 1 FROM ${actionProject} WHERE ${actionProject.workflowId} = ${actionRun.workflowId} AND ${actionProject.organizationId} = ${org} AND ${actionProject.projectId} = ${projectId})`
              : undefined,
          ),
        )
        .orderBy(desc(actionRun.createdAt))
        .limit(Math.min(100, Math.max(1, limit)));
    },
    async latestRunStatuses(org: string, workflowIds: string[]) {
      if (!workflowIds.length) return [];
      return db
        .selectDistinctOn([actionRun.workflowId], {
          workflowId: actionRun.workflowId,
          status: actionRun.status,
        })
        .from(actionRun)
        .where(and(eq(actionRun.organizationId, org), inArray(actionRun.workflowId, workflowIds)))
        .orderBy(
          asc(actionRun.workflowId),
          desc(actionRun.createdAt),
          desc(actionRun.attempt),
          desc(actionRun.id),
        );
    },
    async run(org: string, id: string) {
      return (await db.select().from(actionRun).where(runWhere(org, id)).limit(1))[0];
    },
    async runByKey(org: string, key: string) {
      return (
        await db
          .select()
          .from(actionRun)
          .where(and(eq(actionRun.organizationId, org), eq(actionRun.idempotencyKey, key)))
          .limit(1)
      )[0];
    },
    async createRun(value: Omit<NewRun, "number"> & { number?: number }): Promise<ActionRun> {
      if (value.controller === "github")
        throw new Error("GitHub runs must come from GitHub's authoritative run response");
      return db.transaction(async (tx) => {
        await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, value.organizationId))
          .for("update");
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(value.organizationId, value.workflowId))
          .for("update");
        if (!workflow) throw new Error("Actions workflow was removed before the run was accepted");
        const keyWhere = and(
          eq(actionRun.organizationId, value.organizationId),
          eq(actionRun.idempotencyKey, value.idempotencyKey),
        );
        const [prior] = await tx.select().from(actionRun).where(keyWhere);
        if (prior) {
          if (prior.workflowId !== value.workflowId)
            throw new Error("Actions dispatch identity belongs to another workflow");
          return prior;
        }
        if (!workflow.enabled && !value.originalRunId)
          throw new AppError("This workflow is disabled", 409, "ACTIONS_WORKFLOW_DISABLED");
        const [pending] = await tx
          .select({ value: count() })
          .from(actionRun)
          .where(
            and(eq(actionRun.organizationId, value.organizationId), isNull(actionRun.settledAt)),
          );
        if ((pending?.value ?? 0) >= 100)
          throw new AppError(
            "This organization already has 100 active Actions runs. Finish or cancel some runs before starting more.",
            429,
            "ACTIONS_QUEUE_FULL",
          );
        let number = workflow.nextNumber;
        let attempt = 1;
        if (value.originalRunId) {
          const [original] = await tx
            .select()
            .from(actionRun)
            .where(
              and(
                runWhere(value.organizationId, value.originalRunId),
                eq(actionRun.workflowId, workflow.id),
              ),
            );
          if (!original) throw new Error("Original workflow run is unavailable");
          const [latest] = await tx
            .select({ attempt: actionRun.attempt })
            .from(actionRun)
            .where(
              and(
                eq(actionRun.organizationId, value.organizationId),
                or(eq(actionRun.id, original.id), eq(actionRun.originalRunId, original.id)),
              ),
            )
            .orderBy(desc(actionRun.attempt))
            .limit(1);
          number = original.number;
          attempt = (latest?.attempt ?? 1) + 1;
        } else {
          await tx
            .update(actionWorkflow)
            .set({ nextNumber: number + 1 })
            .where(workflowWhere(value.organizationId, value.workflowId));
        }
        const [inserted] = await tx
          .insert(actionRun)
          .values({
            ...value,
            number,
            attempt,
            ...((value.attempt ?? 1) !== attempt && { admission: null }),
          })
          .onConflictDoNothing({ target: [actionRun.organizationId, actionRun.idempotencyKey] })
          .returning();
        if (inserted) return inserted;
        const [existing] = await tx.select().from(actionRun).where(keyWhere);
        return existing!;
      });
    },
    async requestCancel(org: string, id: string) {
      await db
        .update(actionRun)
        .set({ cancelRequestedAt: new Date(), status: "cancelling", updatedAt: new Date() })
        .where(and(runWhere(org, id), isNull(actionRun.finishedAt)));
    },
    async setRunAdmission(
      org: string,
      id: string,
      admission: ActionRunAdmission,
      expectedUpdatedAt?: Date,
    ) {
      return db.transaction(async (tx) => {
        const [identity] = await tx.select().from(actionRun).where(runWhere(org, id));
        if (!identity) throw new AppError("Workflow run not found", 404, "ACTIONS_RUN_NOT_FOUND");
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        if (!workflow || workflow.updatedAt.toISOString() !== admission.workflowVersion)
          throw new AppError(
            "Workflow access changed. Refresh before approving or starting this run.",
            409,
            "ACTIONS_ACCESS_CHANGED",
          );
        const [current] = await tx.select().from(actionRun).where(runWhere(org, id)).for("update");
        if (!current || current.finishedAt || current.cancelRequestedAt) return current;
        if (
          expectedUpdatedAt &&
          current.updatedAt.getTime() !== expectedUpdatedAt.getTime() &&
          admission.state === "allowed"
        )
          return current;
        // A background read started before an approval must not undo it.
        const value =
          admission.state === "approval_required" &&
          current.approvedAt &&
          current.approvalKey === admission.key
            ? { ...admission, state: "allowed" as const, reason: "allowed" as const }
            : admission;
        if (isDeepStrictEqual(value, current.admission)) return current;
        return (
          await tx
            .update(actionRun)
            .set({ admission: value, updatedAt: new Date() })
            .where(runWhere(org, id))
            .returning()
        )[0];
      });
    },
    async approve(org: string, id: string, userId: string, key?: string) {
      return db.transaction(async (tx) => {
        const [identity] = await tx.select().from(actionRun).where(runWhere(org, id));
        if (!identity) throw new AppError("Workflow run not found", 404, "ACTIONS_RUN_NOT_FOUND");
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        const [run] = await tx.select().from(actionRun).where(runWhere(org, id)).for("update");
        if (!run || !workflow || run.finishedAt || run.cancelRequestedAt)
          throw new AppError("This run can no longer be approved", 409, "ACTIONS_RUN_CHANGED");
        // Compatibility for an existing independent fork request. New policies
        // always require the exact key shown in the review screen.
        const legacy =
          !workflow.accessPolicy && run.controller === "openship" && run.untrusted && !key;
        if (
          !legacy &&
          (!key ||
            key !== run.admission?.key ||
            run.admission.workflowVersion !== workflow.updatedAt.toISOString() ||
            run.admission.state === "blocked" ||
            (run.admission.state !== "approval_required" && run.approvalKey !== key))
        )
          throw new AppError(
            "Run access or approval details changed. Refresh and review this attempt again.",
            409,
            "ACTIONS_ACCESS_CHANGED",
          );
        if (run.approvedAt && (legacy || run.approvalKey === key)) return run;
        return (
          await tx
            .update(actionRun)
            .set({
              approvedAt: new Date(),
              approvedBy: userId,
              approvalKey: key ?? null,
              admission: run.admission
                ? { ...run.admission, state: "allowed", reason: "allowed" }
                : null,
              status: run.controller === "github" ? run.status : "queued",
              updatedAt: new Date(),
            })
            .where(runWhere(org, id))
            .returning()
        )[0];
      });
    },
    async pendingRuns(limit = 50) {
      return db
        .select({ id: actionRun.id, organizationId: actionRun.organizationId })
        .from(actionRun)
        .where(
          and(
            eq(actionRun.controller, "openship"),
            isNull(actionRun.settledAt),
            or(isNull(actionRun.leaseUntil), lt(actionRun.leaseUntil, new Date())),
          ),
        )
        .orderBy(asc(actionRun.updatedAt), asc(actionRun.createdAt))
        .limit(limit);
    },
    async claimRun(org: string, id: string, owner: string, ttlMs = 60_000) {
      const now = new Date();
      return (
        await db
          .update(actionRun)
          .set({ leaseOwner: owner, leaseUntil: new Date(now.getTime() + ttlMs) })
          .where(
            and(
              runWhere(org, id),
              isNull(actionRun.settledAt),
              or(
                isNull(actionRun.leaseUntil),
                lt(actionRun.leaseUntil, now),
                eq(actionRun.leaseOwner, owner),
              ),
            ),
          )
          .returning()
      )[0];
    },
    async releaseRun(org: string, id: string, owner: string) {
      await db
        .update(actionRun)
        .set({ leaseOwner: null, leaseUntil: null, updatedAt: new Date() })
        .where(and(runWhere(org, id), eq(actionRun.leaseOwner, owner)));
    },
    async updateRun(
      org: string,
      id: string,
      owner: string,
      data: Partial<Pick<ActionRun, "status" | "error" | "startedAt" | "finishedAt" | "settledAt">>,
    ) {
      return (
        await db
          .update(actionRun)
          .set({ ...data, updatedAt: new Date() })
          .where(
            and(
              runWhere(org, id),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          )
          .returning()
      )[0];
    },
    async activateRun(org: string, id: string, owner: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        // A brief tenant lock serializes concurrency groups across workflows and replicas.
        await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, org))
          .for("update");
        const [identity] = await tx.select().from(actionRun).where(runWhere(org, id));
        if (!identity) return false;
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        const [run] = await tx
          .select()
          .from(actionRun)
          .where(
            and(
              runWhere(org, id),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          )
          .for("update");
        if (!run || run.controller !== "openship" || !actionRunAdmitted(workflow, run))
          return false;
        if (run.startedAt) return true;
        if (run.concurrencyGroup) {
          const others = await tx
            .select()
            .from(actionRun)
            .where(
              and(
                eq(actionRun.organizationId, org),
                eq(actionRun.concurrencyGroup, run.concurrencyGroup),
                ne(actionRun.id, id),
                or(
                  isNull(actionRun.finishedAt),
                  sql`EXISTS (SELECT 1 FROM ${actionJob} WHERE ${actionJob.runId} = ${actionRun.id} AND ${actionJob.cleanedAt} IS NULL)`,
                ),
              ),
            );
          if (others.some((other) => other.createdAt > run.createdAt)) {
            await tx
              .update(actionRun)
              .set({ cancelRequestedAt: new Date(), status: "cancelling" })
              .where(runWhere(org, id));
            return false;
          }
          const cancelled = others.filter(
            (other) => !other.finishedAt && (!other.startedAt || run.cancelInProgress),
          );
          if (cancelled.length)
            await tx
              .update(actionRun)
              .set({ cancelRequestedAt: new Date(), status: "cancelling" })
              .where(
                inArray(
                  actionRun.id,
                  cancelled.map((r) => r.id),
                ),
              );
          if (others.some((other) => other.startedAt)) return false;
        }
        await tx
          .update(actionRun)
          .set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
          .where(runWhere(org, id));
        return true;
      });
    },
    async jobs(org: string, runId: string) {
      return db
        .select()
        .from(actionJob)
        .where(and(eq(actionJob.organizationId, org), eq(actionJob.runId, runId)))
        .orderBy(asc(actionJob.createdAt), asc(actionJob.matrixIndex));
    },
    async job(org: string, id: string) {
      return (await db.select().from(actionJob).where(jobWhere(org, id)).limit(1))[0];
    },
    async oidcGrant(org: string, runId: string, jobId: string) {
      return db.transaction(async (tx) => {
        const [identity] = await tx.select().from(actionRun).where(runWhere(org, runId));
        if (!identity) return;
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        const [run] = await tx.select().from(actionRun).where(runWhere(org, runId)).for("update");
        const [job] = await tx.select().from(actionJob).where(jobWhere(org, jobId)).for("update");
        if (
          !run ||
          !job ||
          job.runId !== run.id ||
          !job.runnerId ||
          job.cancelRequestedAt ||
          job.finishedAt ||
          job.cleanedAt ||
          !job.workerStartedAt ||
          run.untrusted ||
          job.spec?.permissions["id-token"] !== "write"
        )
          return;
        const [runner] = await tx
          .select()
          .from(actionRunner)
          .where(runnerWhere(org, job.runnerId))
          .for("update");
        if (!runner || !actionRunnerAdmitted(workflow, run, runner)) return;
        const ancestors = job.spec.scope?.map((frame) => frame.jobId) ?? [];
        if (ancestors.length) {
          const parents = await tx
            .select()
            .from(actionJob)
            .where(and(eq(actionJob.runId, run.id), inArray(actionJob.id, ancestors)));
          if (
            parents.length !== ancestors.length ||
            parents.some((parent) => parent.cancelRequestedAt || parent.finishedAt)
          )
            return;
        }
        return { run, job };
      });
    },
    async expandJobs(
      org: string,
      runId: string,
      owner: string,
      jobKey: string,
      specs: ActionJobSpec[],
      skip = false,
    ) {
      return db.transaction(async (tx) => {
        const [run] = await tx
          .select()
          .from(actionRun)
          .where(
            and(
              runWhere(org, runId),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          )
          .for("update");
        if (!run || run.controller !== "openship" || run.expandedJobs.includes(jobKey)) return;
        const [total] = await tx
          .select({ value: count() })
          .from(actionJob)
          .where(eq(actionJob.runId, runId));
        if (
          (total?.value ?? 0) +
            Math.max(1, specs.length) +
            run.plan.jobs.filter(
              (definition) => definition.id !== jobKey && !run.expandedJobs.includes(definition.id),
            ).length >
          ACTIONS_MAX_JOBS
        )
          throw new Error(`Workflow exceeds ${ACTIONS_MAX_JOBS} concrete jobs`);
        const values = specs.length ? specs : [null];
        await tx.insert(actionJob).values(
          values.map((spec, index) => ({
            id: generateId("ajob"),
            organizationId: org,
            runId,
            jobKey,
            matrixIndex: index,
            spec,
            status: (skip || !spec ? "skipped" : "queued") as ActionJob["status"],
            finishedAt: skip || !spec ? new Date() : null,
            cleanedAt: skip || !spec ? new Date() : null,
          })),
        );
        await tx
          .update(actionRun)
          .set({ expandedJobs: [...run.expandedJobs, jobKey] })
          .where(runWhere(org, runId));
      });
    },
    async updateJob(
      org: string,
      id: string,
      owner: string,
      changes: Partial<
        Pick<
          ActionJob,
          | "status"
          | "directory"
          | "workerBinary"
          | "providerWorkspaceId"
          | "providerRequestedAt"
          | "workerStartedAt"
          | "result"
          | "error"
          | "startedAt"
          | "finishedAt"
          | "cleanedAt"
          | "checkRunId"
          | "checkStatus"
          | "checkError"
          | "checkRetryAt"
          | "cancelRequestedAt"
        >
      >,
    ) {
      return (
        await db
          .update(actionJob)
          .set({ ...changes, updatedAt: new Date() })
          .where(
            and(
              jobWhere(org, id),
              sql`EXISTS (SELECT 1 FROM ${actionRun} WHERE ${actionRun.id} = ${actionJob.runId} AND ${actionRun.leaseOwner} = ${owner} AND ${actionRun.leaseUntil} > now())`,
            ),
          )
          .returning()
      )[0];
    },
    async startJob(org: string, id: string, owner: string) {
      return db.transaction(async (tx) => {
        const [jobIdentity] = await tx.select().from(actionJob).where(jobWhere(org, id));
        if (!jobIdentity) return;
        const [identity] = await tx
          .select()
          .from(actionRun)
          .where(runWhere(org, jobIdentity.runId));
        if (!identity) return;
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        const [run] = await tx
          .select()
          .from(actionRun)
          .where(
            and(
              runWhere(org, identity.id),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          )
          .for("update");
        if (!run || run.controller !== "openship" || !jobIdentity.runnerId) return;
        const [runner] = await tx
          .select()
          .from(actionRunner)
          .where(runnerWhere(org, jobIdentity.runnerId))
          .for("update");
        if (!runner || !actionRunnerAdmitted(workflow, run, runner)) return;
        return (
          await tx
            .update(actionJob)
            .set({
              workerStartedAt: sql`COALESCE(${actionJob.workerStartedAt}, now())`,
              error: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                jobWhere(org, id),
                isNull(actionJob.cancelRequestedAt),
                isNull(actionJob.finishedAt),
                isNull(actionJob.cleanedAt),
              ),
            )
            .returning()
        )[0];
      });
    },
    async reserveRunner(
      org: string,
      jobId: string,
      runnerId: string | null,
      owner: string,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, org))
          .for("update");
        const [jobIdentity] = await tx.select().from(actionJob).where(jobWhere(org, jobId));
        if (!jobIdentity) return false;
        const [identity] = await tx
          .select()
          .from(actionRun)
          .where(runWhere(org, jobIdentity.runId));
        if (!identity) return false;
        const [workflow] = await tx
          .select()
          .from(actionWorkflow)
          .where(workflowWhere(org, identity.workflowId))
          .for("update");
        const [job] = await tx.select().from(actionJob).where(jobWhere(org, jobId)).for("update");
        if (!job || actionFinished(job.status) || job.cancelRequestedAt || !job.spec) return false;
        const [run] = await tx
          .select()
          .from(actionRun)
          .where(
            and(
              runWhere(org, job.runId),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          );
        if (
          !run ||
          run.controller !== "openship" ||
          !actionRunAdmitted(workflow, run) ||
          (runnerId !== null && !workflow!.runnerIds.includes(runnerId))
        )
          return false;
        if (job.runnerId) return job.runnerId === runnerId;
        if (runnerId === null) {
          if (!job.spec.call) return false;
          if (job.startedAt) return true;
        } else {
          if (job.spec.call) return false;
          const [runner] = await tx
            .select()
            .from(actionRunner)
            .where(and(runnerWhere(org, runnerId), eq(actionRunner.enabled, true)))
            .for("update");
          if (
            !runner ||
            !actionRunnerAdmitted(workflow, run, runner) ||
            actionRunnerMismatch(runner.capabilities, runner.config, job.spec)
          )
            return false;
          if ((await actionRunnerAllocationCount(tx, org, runner)) >= runner.config.maxParallel)
            return false;
        }
        const [siblings] = await tx
          .select({ value: count() })
          .from(actionJob)
          .where(
            and(
              eq(actionJob.runId, run.id),
              eq(actionJob.jobKey, job.jobKey),
              sql`${actionJob.startedAt} IS NOT NULL`,
              isNull(actionJob.cleanedAt),
            ),
          );
        if ((siblings?.value ?? 0) >= job.spec.maxParallel) return false;
        for (const group of [job.spec.concurrency, job.spec.workflowConcurrency].filter(
          (value) => !!value,
        )) {
          const occupied = await tx
            .select({ id: actionJob.id })
            .from(actionJob)
            .innerJoin(actionRun, eq(actionRun.id, actionJob.runId))
            .where(
              and(
                eq(actionJob.organizationId, org),
                ne(actionJob.id, job.id),
                isNull(actionJob.cleanedAt),
                sql`${actionJob.startedAt} IS NOT NULL`,
                sql`(${actionJob.spec}->'concurrency'->>'group' = ${group.group} OR ${actionJob.spec}->'workflowConcurrency'->>'group' = ${group.group})`,
                sql`${actionRun.configuration}->>'owner' = ${run.configuration.owner}`,
                sql`${actionRun.configuration}->>'repo' = ${run.configuration.repo}`,
              ),
            );
          if (occupied.length) {
            if (group.cancelInProgress)
              await tx
                .update(actionJob)
                .set({ cancelRequestedAt: new Date() })
                .where(
                  inArray(
                    actionJob.id,
                    occupied.map((j) => j.id),
                  ),
                );
            return false;
          }
        }
        await tx
          .update(actionJob)
          .set({
            runnerId,
            status: "running",
            startedAt: new Date(),
            error: null,
            updatedAt: new Date(),
          })
          .where(jobWhere(org, jobId));
        return true;
      });
    },
    async appendEvents(org: string, jobId: string, owner: string, incoming: ActionWorkerEvent[]) {
      if (!incoming.length) return;
      await db.transaction(async (tx) => {
        const [job] = await tx.select().from(actionJob).where(jobWhere(org, jobId)).for("update");
        if (!job) return;
        const [run] = await tx
          .select({ id: actionRun.id })
          .from(actionRun)
          .where(
            and(
              runWhere(org, job.runId),
              eq(actionRun.leaseOwner, owner),
              gt(actionRun.leaseUntil, new Date()),
            ),
          );
        if (!run) return;
        let bytes = job.logBytes;
        let sequence = job.lastEventSequence;
        const values = [];
        for (const event of incoming) {
          if (event.sequence <= sequence) continue;
          sequence = event.sequence;
          const size = Buffer.byteLength(JSON.stringify(event));
          if (event.type === "log" && bytes + size > ACTIONS_MAX_LOG_BYTES) continue;
          bytes += size;
          values.push({
            id: generateId("aevt"),
            organizationId: org,
            runId: job.runId,
            jobId,
            sequence,
            event,
          });
        }
        if (values.length)
          await tx
            .insert(actionEvent)
            .values(values)
            .onConflictDoNothing({ target: [actionEvent.jobId, actionEvent.sequence] });
        await tx
          .update(actionJob)
          .set({ lastEventSequence: sequence, logBytes: bytes })
          .where(jobWhere(org, jobId));
      });
    },
    async events(org: string, jobId: string, after = 0, limit = 250) {
      return db
        .select()
        .from(actionEvent)
        .where(
          and(
            eq(actionEvent.organizationId, org),
            eq(actionEvent.jobId, jobId),
            gt(actionEvent.sequence, after),
          ),
        )
        .orderBy(asc(actionEvent.sequence))
        .limit(Math.min(limit, 500));
    },
    async jobByCheck(org: string, checkId: string) {
      return (
        await db
          .select()
          .from(actionJob)
          .where(and(eq(actionJob.organizationId, org), eq(actionJob.checkRunId, checkId)))
          .limit(1)
      )[0];
    },
  };
}
