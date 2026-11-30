import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import { issuePurchaseTicket } from "./namespace-purchase";
import { z } from "zod";
import type { ExecutionContext } from "../../../context";
import { getOblienClient } from "../../lib/oblien-client";
import { cloudBillingOwner, ensureDefaultCloudWorkspace } from "../../lib/cloud-workspace-scope";
import { ensureNamespace } from "../../lib/openship-cloud";
import { billingReturnUrl } from "./billing-return-url";
import { listPlans } from "./billing-application.service";
import { assertBillingEnabled } from "./billing.service";

const replySchema = z.object({
  url: z.string().url(),
  namespace: z.string(),
  expiresIn: z.number().int().positive(),
});

export async function namespaceDashboard(
  ctx: ExecutionContext,
  input: { workspaceId?: string; purchase?: boolean },
) {
  if (ctx.sessionKind !== "cookie" || ctx.principalKind || ctx.tokenScope)
    throw new AppError(
      "Open the namespace from your signed-in dashboard.",
      403,
      "BROWSER_SESSION_REQUIRED",
    );
  if (!input.workspaceId) {
    const workspaces = await repos.cloudWorkspace.listByOrganization(ctx.organizationId);
    if (workspaces.length > 1) {
      const choices = workspaces
        .filter((w) => !w.deletionInProgress)
        .map((w) => ({ id: w.id, name: w.name }));
      if (!choices.length)
        throw new AppError("These workspaces are being deleted.", 409, "CLOUD_WORKSPACE_DELETING");
      return { workspaces: choices };
    }
  }
  const owner = await cloudBillingOwner(ctx.organizationId, input.workspaceId);
  const workspace = owner.workspace ?? (await ensureDefaultCloudWorkspace(ctx.organizationId));
  if (workspace.deletionInProgress)
    throw new AppError("This workspace is being deleted.", 409, "CLOUD_WORKSPACE_DELETING");
  const namespace = await ensureNamespace(ctx.organizationId, workspace.id);
  const purchase =
    input.purchase && workspace.planTierId === "free"
      ? await purchaseOptions(ctx, workspace.id, namespace)
      : undefined;
  const namespaces = getOblienClient().namespaces;
  if (!("dashboardLink" in namespaces) || typeof namespaces.dashboardLink !== "function")
    throw new AppError(
      "The installed Oblien SDK needs namespace dashboard support.",
      503,
      "OBLIEN_SDK_UPGRADE_REQUIRED",
    );
  const reply = replySchema.parse(
    await namespaces.dashboardLink({
      subject: ctx.userId,
      namespace,
      billing: !purchase,
      purchase,
    }),
  );
  const url = new URL(reply.url);
  if (
    reply.namespace !== namespace ||
    url.origin !== "https://oblien.com" ||
    url.username ||
    url.password ||
    url.pathname !== "/apps/namespace" ||
    url.search ||
    !/^#obl_ns_link_[A-Za-z0-9_-]{43}$/.test(url.hash)
  )
    throw new AppError(
      "The provider returned an invalid namespace link.",
      502,
      "OBLIEN_NAMESPACE_LINK_INVALID",
    );
  return { url: url.href, workspaceId: workspace.id, organizationId: ctx.organizationId };
}

async function purchaseOptions(ctx: ExecutionContext, workspaceId: string, namespace: string) {
  assertBillingEnabled();
  const appId = process.env.OPENSHIP_CONNECTION_OBLIEN_CLIENT_ID?.trim();
  if (!appId)
    throw new AppError(
      "The Oblien application is unavailable.",
      503,
      "CONNECTION_OAUTH_UNAVAILABLE",
    );
  const catalog = await listPlans({});
  const offers = catalog.plans.flatMap((plan) => {
    const limits = plan.resourceLimits;
    if (
      !plan.availableForPurchase ||
      plan.billingMode !== "monthly" ||
      !plan.price.monthly ||
      !limits?.max_vcpus ||
      !limits.max_ram_mb ||
      !limits.max_disk_gb
    )
      return [];
    return [
      {
        id: plan.id,
        name: plan.name,
        vcpus: limits.max_vcpus,
        memoryMb: limits.max_ram_mb,
        diskGb: limits.max_disk_gb,
      },
    ];
  });
  if (!offers.length)
    throw new AppError("VM pricing is unavailable.", 503, "BILLING_CATALOG_UNAVAILABLE");
  const url = new URL(
    "/api/proxy/api/billing/namespace-purchase",
    billingReturnUrl("overview", ctx.organizationId, workspaceId),
  );
  const resources = catalog.custom?.resources;
  return {
    appId,
    offers,
    orderUrl: url.href,
    orderToken: await issuePurchaseTicket(ctx, workspaceId, namespace),
    ...(resources
      ? {
          custom: {
            vcpus: resources.cpuCores,
            memoryMb: resources.memoryMb,
            diskGb: resources.diskGb,
          },
        }
      : {}),
  };
}
