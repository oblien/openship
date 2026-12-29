"use client";

import { hasOrganizationRole } from "@repo/core";
import { authClient } from "@/lib/auth-client";

/** Use the active membership query shared by Better Auth, without loading the team roster. */
export function useOrganizationRole(minimum: "owner" | "admin"): boolean {
  const { data, error, isPending } = authClient.useActiveMember();
  return !isPending && !error && hasOrganizationRole(data, minimum);
}
