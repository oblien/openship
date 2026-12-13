import type { HostingKind } from "../accounts";

import type { WorkerStorageBinding } from "./worker-config";
import type { WorkerEventApproval } from "./worker-events";

export interface CloudflareReleaseDestination {
  credentialId: string;
  kind: HostingKind;
  entrypoint?: string;
  /** Server-only. A new sibling must review its own bindings before any build. */
  reviewRequired?: true;
  /** Present only after explicit approval to replace a pre-existing script. */
  linkedWorker?: { name: string; version: string; fingerprint: string; secrets?: string[] };
  wranglerEnv?: string;
  storage?: WorkerStorageBinding[];
  events?: WorkerEventApproval;
}

/** A reviewed change is valid only against the release that was inspected. */
export interface WorkerChange {
  /** Only set by the controller from an incomplete active receipt. */
  repair?: boolean;
  /** One-time admin decisions for bindings leaving Cloudflare inheritance. */
  secretActions?: { name: string; action: "manage" | "remove" }[];
  previous: CloudflareReleaseDestination;
  next: CloudflareReleaseDestination;
  activeId: string;
  revision: string;
  versionId: string;
}

/** Deployment-local progress, independent of the active publication receipt. */
export interface WorkerPublicationProgress {
  resource: string;
  revision: string;
  /** Cloudflare's immutable version ID, verified against the upload annotation. */
  versionId?: string;
  /** Rejected means Cloudflare refused the PUT. Unconfirmed means the response
   * was lost. Unverified means Cloudflare acknowledged the upload but the live
   * version or routing could not be verified. */
  stage:
    | "uploading"
    | "rejected"
    | "unconfirmed"
    | "configuring"
    | "activating"
    | "verifying"
    | "verified"
    | "incomplete"
    | "unverified";
  consumers?: Record<string, { id: string; proof: string }>;
}

export function workerUploadAcknowledged(stage: WorkerPublicationProgress["stage"]) {
  return stage !== "uploading" && stage !== "rejected" && stage !== "unconfirmed";
}
