import { createHash } from "node:crypto";

// Server-only. This key is also part of the ownership tag on existing scripts.
export function workerProjectKey(projectId: string) {
  return "site-" + createHash("sha256").update(projectId).digest("hex").slice(0, 32);
}

export function workerScriptName(key: string, linkedName?: string) {
  return linkedName ?? "os-" + key;
}
