import { AppError, type WorkerPublicationProgress } from "@repo/core";
import { CloudflareApiError } from "../../../cloudflare-api";
import type { ManagedReleaseRequest } from "../../managed-release";

export type ReadWorkerConsumers = (
  projectId: string,
  resource: string,
  revision: string,
) => Promise<
  | {
      deploymentId: string;
      versionId?: string;
      failedChange?: ManagedReleaseRequest["workerChange"];
      consumers: WorkerPublicationProgress["consumers"];
    }
  | undefined
>;

type Stage = WorkerPublicationProgress["stage"];
type Consumer = NonNullable<WorkerPublicationProgress["consumers"]>[string];

export function publicationJournal(
  resource: string,
  revision: string,
  journal?: ManagedReleaseRequest["workerJournal"],
) {
  let current = journal?.saved;
  if (current && (current.resource !== resource || current.revision !== revision))
    throw new AppError("The saved Worker publication changed.", 409, "HOSTING_RELEASE_MISMATCH");

  if (current?.stage === "rejected")
    throw new AppError(
      "Cloudflare rejected this upload. Redeploy to try again.",
      409,
      "HOSTING_RELEASE_MISMATCH",
    );

  async function save(next: WorkerPublicationProgress) {
    await journal?.save(next);
    current = next;
  }

  return {
    get stage() {
      return current?.stage;
    },
    get versionId() {
      return current?.versionId;
    },
    // Only wrap verification reads. A denied PUT remains terminal. When its
    // reply was lost, keep the intent separate from an acknowledged upload.
    async confirm<T>(read: () => Promise<T>): Promise<T> {
      try {
        return await read();
      } catch (error) {
        if (
          !current ||
          !(error instanceof CloudflareApiError) ||
          ![401, 403].includes(error.providerStatus)
        )
          throw error;
        if (current.stage === "unverified" || current.stage === "unconfirmed")
          throw new AppError(
            "Worker traffic is unverified. Restore read access and check the active deployment in Cloudflare before redeploying.",
            409,
            "WORKER_VERIFICATION_DENIED",
          );
        await save({
          ...current,
          stage: current.stage === "uploading" ? "unconfirmed" : "unverified",
        });
        throw new AppError(
          "Worker traffic is unverified. OpenShip will check again without publishing.",
          503,
          "MANAGED_RELEASE_PENDING",
        );
      }
    },
    async pinVersion(versionId: string) {
      if (!current || (current.versionId && current.versionId !== versionId))
        throw new AppError(
          "The Worker version changed during publication.",
          409,
          "HOSTING_RELEASE_MISMATCH",
        );
      if (!current.versionId) await save({ ...current, versionId });
    },
    async advance(stage: Stage, carried?: WorkerPublicationProgress["consumers"]) {
      if (current?.stage === stage) return;
      // Checkpoint proven replacements before PUT so a crash cannot turn a
      // completed replacement into a second detach on the next recovery.
      const previous = carried && Object.keys(carried).length ? { consumers: carried } : {};
      await save({ ...previous, ...current, resource, revision, stage });
    },
    consumer(queue: string) {
      return current?.consumers?.[queue];
    },
    async created(queue: string, receipt: Consumer) {
      await save({
        ...current,
        resource,
        revision,
        stage: "configuring",
        consumers: { ...current?.consumers, [queue]: receipt },
      });
    },
  };
}

export type PublicationJournal = ReturnType<typeof publicationJournal>;
