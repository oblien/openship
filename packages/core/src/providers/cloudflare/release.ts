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
  /** Unconfirmed means even the upload response was lost. Unverified means
   * Cloudflare acknowledged the upload. Both allow only a read-only recheck. */
  stage: "uploading" | "unconfirmed" | "configuring" | "activating" | "verifying" | "verified" | "incomplete" | "unverified";
  consumers?: Record<string, { id: string; proof: string }>;
}
