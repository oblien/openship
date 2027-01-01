import { AppError } from "@repo/core";

// These need an operator or a billing change. Retrying the same command now
// cannot help. The next scheduled run still checks current access normally.
export function scheduledAccessBlock(error: unknown) {
  if (error instanceof AppError && (error.code === "MANAGEMENT_PLAN_REQUIRED" ||
      error.code === "CLOUD_BILLING_BLOCKED" || error.code === "CLOUD_WORKSPACE_STOPPED" ||
      error.code === "DEPLOYMENT_SERVER_REQUIRED")) return error.code;
}

// createOnce also scopes by organization, recipient and channel. Keep each
// target and reason separate, and allow a reminder on the next UTC day.
export function scheduledAccessEmailKey(code: string, scope: (string | null | undefined)[], at = new Date()) {
  return JSON.stringify(["scheduled-access", at.toISOString().slice(0, 10), code, ...scope]);
}
