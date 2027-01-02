import { ValidationError } from "@repo/core";

interface PolicyPayload {
  payloadKind?: string | null;
  preHook?: string | null;
  postHook?: string | null;
}

/** Commands grant execution in the project, including when attached to a volume policy. */
export function hasBackupCommands(policy: PolicyPayload): boolean {
  return !!(policy.preHook || policy.postHook || policy.payloadKind === "custom_command");
}

/** Mail captures run a server-generated plan. A saved policy can predate the editor. */
export function assertMailBackupPlan(policy: PolicyPayload): void {
  if (policy.payloadKind !== "custom_command" || policy.preHook || policy.postHook) {
    throw new ValidationError("Mail backups require the built-in plan without hooks. Save the policy again in Mail settings.");
  }
}
