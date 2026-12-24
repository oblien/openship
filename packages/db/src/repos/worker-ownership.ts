import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ConflictError } from "@repo/core";
import { workerProjectKey, workerScriptName } from "@repo/core/cloudflare-worker";
import type { Database, DatabaseTransaction } from "../connection";
import { credential, deployment, organization, project } from "../schema";
import type { NewProject } from "./project.repo";

export type WorkerOwner = { id: string; kind: "git" | "import" };

// Different credentials can address the same Cloudflare account.
// Derive claims from the projects themselves so legacy rows participate and
// unlinking or deleting a project cannot leave a stale reservation behind.
export async function workerOwners(
  db: Database | DatabaseTransaction,
  org: string,
  account: string,
) {
  const rows = await db
    .select({
      id: project.id,
      linked: sql<string | null>`${project.cloudflareRelease}->'linkedWorker'->>'name'`,
      scriptId: sql<string | null>`${project.providerImport}->>'id'`,
      imported: sql<string | null>`${project.providerImport}->>'name'`,
    })
    .from(project)
    .innerJoin(
      credential,
      eq(
        credential.id,
        sql<string>`coalesce(${project.cloudflareCredentialId}, ${project.importCredentialId})`,
      ),
    )
    .where(
      and(
        eq(project.organizationId, org),
        isNull(project.deletedAt),
        eq(credential.organizationId, org),
        eq(credential.provider, "cloudflare"),
        sql`${credential.publicFields}->>'accountId' = ${account}`,
        or(
          isNotNull(project.cloudflareRelease),
          sql`${project.providerImport}->>'kind' = 'worker'`,
        ),
      ),
    );
  const owners = new Map<string, (WorkerOwner & { scriptId?: string })[]>();
  for (const { id, linked, imported, scriptId } of rows) {
    const name = imported ?? workerScriptName(workerProjectKey(id), linked ?? undefined);
    const list = owners.get(name) ?? [];
    list.push(
      imported ? { id, kind: "import", scriptId: scriptId ?? undefined } : { id, kind: "git" },
    );
    owners.set(name, list);
  }
  return owners;
}

export async function assertWorkerAvailable(
  db: Database | DatabaseTransaction,
  org: string,
  account: string,
  name: string,
  expected?: WorkerOwner,
) {
  const claims = await workerOwners(db, org, account);
  const owners = claims.get(name);
  if (
    expected &&
    !owners?.some((owner) => owner.id === expected.id && owner.kind === expected.kind)
  )
    throw new ConflictError(
      "This project no longer controls the Worker. Refresh and review the connection.",
    );
  if (owners?.some((owner) => owner.id !== expected?.id))
    throw new ConflictError(
      "Another project controls this Cloudflare Worker. Open that project or unlink the import first.",
    );
  return claims;
}

type WorkerProject = Pick<NewProject, "organizationId" | "providerImport" | "cloudflareRelease"> & {
  id: string;
};

export async function reserveWorker(
  tx: DatabaseTransaction,
  row: WorkerProject,
  expectedAccountId?: string,
) {
  const imported = row.providerImport?.kind === "worker" ? row.providerImport : undefined;
  const release = row.cloudflareRelease;
  const destination = release ?? imported;
  if (!destination) return;
  const org = row.organizationId;
  // Creation and a change of script name use the same transaction lock. A
  // concurrent claim via a second credential must wait for the first commit.
  await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, org))
    .for("no key update");
  const [connection] = await tx
    .select({ fields: credential.publicFields })
    .from(credential)
    .where(
      and(
        eq(credential.id, destination.credentialId),
        eq(credential.organizationId, org),
        eq(credential.provider, "cloudflare"),
      ),
    )
    .for("share");
  const account = connection?.fields.accountId;
  if (!account) throw new ConflictError("Refresh the Cloudflare connection.");
  // The connection can move after placement authorization but before this lock.
  if (expectedAccountId !== undefined && account !== expectedAccountId)
    throw new ConflictError("The Cloudflare account changed. Review the destination again.");
  const name =
    imported?.name ?? workerScriptName(workerProjectKey(row.id), release?.linkedWorker?.name);
  await assertWorkerAvailable(tx, org, account, name);
}

// A rejected link check can leave a failed deployment before any upload.
// A definitive PUT rejection is also safe. Unknown outcomes still require recovery.
export function workerLinkUnpublished() {
  return and(
    isNull(project.activeDeploymentId),
    isNull(project.deletedAt),
    eq(project.deletionInProgress, false),
    sql`not exists (select 1 from ${deployment} where ${deployment.projectId} = ${project.id} and (
      ${deployment.status} not in ('failed', 'cancelled', 'action_required')
      or (${deployment.meta}->'cloudflareProgress' is not null
        and ${deployment.meta} #>> '{cloudflareProgress,stage}' is distinct from 'rejected')
      or ${deployment.meta}->'cloudflareUpload' is not null
      or ${deployment.meta}->'cloudflarePublication' is not null
    ))`,
  );
}
