import type { Context } from "hono";
import { DnsPlanSelectionSchema, parseInput } from "@repo/contracts";
import { getRequestContext } from "../../lib/request-context";
import { permission } from "../../lib/permission";

/** The DNS connection belongs to the requesting workspace, including when
 * the authoritative records come from a linked mail service. */
export async function mailDnsRequest(c: Context, action: "plan" | "apply") {
  const ctx = getRequestContext(c);
  await permission.assert(ctx, {
    resourceType: "settings", resourceId: "*", action: action === "plan" ? "read" : "admin",
  });
  c.header("Cache-Control", "no-store");
  const actor = { organizationId: ctx.organizationId, userId: ctx.userId };
  if (action === "plan") {
    const selection = parseInput(DnsPlanSelectionSchema, { credentialId: c.req.query("credentialId") });
    return { ...actor, action, ...selection } as const;
  }
  // All apply routes validate the request body against DnsReviewInputSchema.
  const { planId } = await c.req.json<{ planId: string }>();
  return { ...actor, action, planId } as const;
}
